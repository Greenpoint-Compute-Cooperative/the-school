// Class requests and votes, applications to teach and their review.
import { createLoginToken, loginUrl, requireAdmin, requireInstructor, requireManager, requireProgramManager, reviewerEmails, upsertUser } from '../auth.ts';
import type { Ctx } from '../ctx.ts';
import { audit, auditStmt, emailStmt, nowIso, queueEmail, rateLimit } from '../ctx.ts';
import { all, first, run, stmt } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { firstName, newId, parseJson, slugify } from '../util.ts';
import { asObject, optStr, optUrlList, reqEmail, reqStr } from '../validate.ts';
import { findProgram } from './shared.ts';

// ---- mailing list ----

/** POST /api/subscribe {email, name?, programs?: slug[], source?} — idempotent: signing up twice updates the interests. */
export async function subscribe(ctx: Ctx, input: unknown) {
  const o = asObject(input);
  const email = reqEmail(o);
  const name = optStr(o, 'name', { max: 120 }) ?? '';
  const source = optStr(o, 'source', { max: 40 }) ?? 'home';
  const slugs: string[] = [];
  if (o.programs !== undefined) {
    if (!Array.isArray(o.programs) || o.programs.length > 20) throw badRequest('invalid_field', 'programs must be a list of program slugs.');
    for (const ref of o.programs) {
      const p = typeof ref === 'string' ? await findProgram(ctx, ref) : null;
      if (!p) throw badRequest('invalid_program', 'No such program.');
      slugs.push(p.slug as string);
    }
  }
  await rateLimit(ctx, `subscribe:ip:${ctx.ip}`, 20, 3600);
  await rateLimit(ctx, `subscribe:email:${email}`, 5, 3600);
  const now = nowIso(ctx);
  await run(
    ctx.db,
    `INSERT INTO subscribers (id, email, name, programs, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET programs = excluded.programs, updated_at = excluded.updated_at,
       name = CASE WHEN excluded.name = '' THEN subscribers.name ELSE excluded.name END`,
    newId('sub'), email, name, JSON.stringify(slugs), source, now, now,
  );
  return { ok: true, programs: slugs };
}

/** GET /api/admin/subscribers — admins only; this is the one place subscriber emails are listed. */
export async function listSubscribers(ctx: Ctx) {
  requireAdmin(ctx);
  const rows = await all(ctx.db, 'SELECT email, name, programs, source, created_at FROM subscribers ORDER BY created_at DESC LIMIT 5000');
  return { count: rows.length, subscribers: rows.map((r) => ({ ...r, programs: parseJson<string[]>(r.programs as string, []) })) };
}

// ---- class requests ----

export async function listRequests(ctx: Ctx, q: { sort?: unknown; status?: unknown }) {
  const sort = q.sort === 'new' ? 'r.created_at DESC' : 'votes DESC, r.created_at DESC';
  const status = q.status ? String(q.status) : 'active';
  const where = status === 'all' ? '1 = 1' : status === 'active' ? "r.status IN ('open', 'claimed')" : 'r.status = ?1';
  const rows = await all(
    ctx.db,
    `SELECT r.id, r.topic, r.detail, r.status, r.requester_name, r.created_at, r.is_sample,
       p.slug AS program_slug, p.name AS program_name, i.slug AS claimed_slug, i.display_name AS claimed_name,
       c.slug AS class_slug, c.title AS class_title, c.status AS class_status,
       (SELECT COUNT(*) FROM request_votes v WHERE v.request_id = r.id) AS votes
     FROM class_requests r LEFT JOIN programs p ON p.id = r.program_id LEFT JOIN instructors i ON i.user_id = r.claimed_by
     LEFT JOIN classes c ON c.id = r.class_id
     WHERE ${where} ORDER BY ${sort} LIMIT 300`,
    ...(status === 'all' || status === 'active' ? [] : [status]),
  );
  return rows.map(requestOut);
}

function requestOut(r: Record<string, any>) {
  return {
    id: r.id,
    topic: r.topic,
    detail: r.detail,
    status: r.status,
    votes: r.votes,
    requested_by: firstName(r.requester_name) || null,
    program: r.program_slug ? { slug: r.program_slug, name: r.program_name } : null,
    claimed_by: r.claimed_slug ? { slug: r.claimed_slug, display_name: r.claimed_name } : null,
    class: r.class_slug && r.class_status === 'published' ? { slug: r.class_slug, title: r.class_title } : null,
    created_at: r.created_at,
    is_sample: !!r.is_sample,
  };
}

async function requestById(ctx: Ctx, id: string) {
  const rows = await all(
    ctx.db,
    `SELECT r.id, r.topic, r.detail, r.status, r.requester_name, r.created_at, r.is_sample,
       p.slug AS program_slug, p.name AS program_name, i.slug AS claimed_slug, i.display_name AS claimed_name,
       c.slug AS class_slug, c.title AS class_title, c.status AS class_status,
       (SELECT COUNT(*) FROM request_votes v WHERE v.request_id = r.id) AS votes
     FROM class_requests r LEFT JOIN programs p ON p.id = r.program_id LEFT JOIN instructors i ON i.user_id = r.claimed_by
     LEFT JOIN classes c ON c.id = r.class_id WHERE r.id = ?`,
    id,
  );
  if (!rows[0]) throw notFound('No such class request.');
  return requestOut(rows[0]);
}

/** POST /api/requests {topic, detail?, name, email, program?} — the requester's vote is counted. */
export async function createRequest(ctx: Ctx, input: unknown) {
  const o = asObject(input);
  const topic = reqStr(o, 'topic', { min: 3, max: 120 });
  const detail = optStr(o, 'detail', { max: 2000 }) ?? '';
  const email = ctx.user && !o.email ? ctx.user.email : reqEmail(o);
  const name = optStr(o, 'name', { max: 120 }) ?? ctx.user?.name ?? '';
  let programId: string | null = null;
  const programRef = optStr(o, 'program', { max: 80 }) ?? optStr(o, 'program_id', { max: 80 });
  if (programRef) {
    const p = await findProgram(ctx, programRef);
    if (!p) throw badRequest('invalid_program', 'No such program.');
    programId = p.id;
  }
  await rateLimit(ctx, `request:ip:${ctx.ip}`, 10, 3600);
  await rateLimit(ctx, `request:email:${email}`, 5, 3600);
  const id = newId('req');
  const now = nowIso(ctx);
  await ctx.db.batch([
    stmt(ctx.db, 'INSERT INTO class_requests (id, topic, detail, requester_email, requester_name, program_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, topic, detail, email, name, programId, now, now),
    stmt(ctx.db, 'INSERT INTO request_votes (request_id, email, name, created_at) VALUES (?, ?, ?, ?)', id, email, name, now),
    auditStmt(ctx, 'request.create', 'class_request', id),
  ]);
  return requestById(ctx, id);
}

/** POST /api/requests/:id/vote {email, name?} — one vote per email per request. */
export async function voteRequest(ctx: Ctx, id: string, input: unknown) {
  const o = asObject(input ?? {});
  const email = ctx.user && !o.email ? ctx.user.email : reqEmail(o);
  const name = optStr(o, 'name', { max: 120 }) ?? ctx.user?.name ?? '';
  const exists = await first(ctx.db, 'SELECT status FROM class_requests WHERE id = ?', id);
  if (!exists) throw notFound('No such class request.');
  await rateLimit(ctx, `vote:ip:${ctx.ip}`, 60, 3600);
  const n = await run(ctx.db, 'INSERT INTO request_votes (request_id, email, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', id, email, name, nowIso(ctx));
  const r = await requestById(ctx, id);
  return { request_id: id, votes: r.votes, voted: true, already_voted: n === 0, request: r };
}

/** POST /api/requests/:id/claim {class_id?} — an instructor says "I'll teach this", optionally linking their class. */
export async function claimRequest(ctx: Ctx, id: string, input: unknown) {
  const { user } = await requireInstructor(ctx);
  const o = asObject(input ?? {});
  const r = await first<{ status: string; claimed_by: string | null }>(ctx.db, 'SELECT status, claimed_by FROM class_requests WHERE id = ?', id);
  if (!r) throw notFound('No such class request.');
  if (r.status === 'fulfilled') throw conflict('already_fulfilled', 'This request already has a class.');
  if (r.claimed_by && r.claimed_by !== user.id) throw conflict('already_claimed', 'Another instructor has claimed this request.');
  let classId: string | null = null;
  const classRef = optStr(o, 'class_id', { max: 120 });
  if (classRef) {
    const c = await first<{ id: string; instructor_id: string; status: string }>(ctx.db, 'SELECT id, instructor_id, status FROM classes WHERE id = ?1 OR slug = ?1', classRef);
    if (!c) throw badRequest('invalid_class', 'No such class.');
    if (c.instructor_id !== user.id) throw forbidden('You can only link your own class.');
    classId = c.id;
  }
  const n = await run(
    ctx.db,
    "UPDATE class_requests SET status = ?, claimed_by = ?, class_id = COALESCE(?, class_id), updated_at = ? WHERE id = ? AND status <> 'fulfilled' AND (claimed_by IS NULL OR claimed_by = ?)",
    'claimed',
    user.id,
    classId,
    nowIso(ctx),
    id,
    user.id,
  );
  if (n !== 1) throw conflict('already_claimed', 'Someone else claimed this request just now.');
  if (classId) {
    const published = await first(ctx.db, "SELECT 1 AS x FROM classes WHERE id = ? AND status = 'published'", classId);
    if (published) await run(ctx.db, "UPDATE class_requests SET status = 'fulfilled' WHERE id = ?", id);
  }
  await audit(ctx, 'request.claim', 'class_request', id, { class_id: classId });
  return requestById(ctx, id);
}

// ---- applications ----

/** POST /api/applications — always pending until a steward or admin decides. */
export async function createApplication(ctx: Ctx, input: unknown) {
  const o = asObject(input);
  const email = reqEmail(o);
  const name = reqStr(o, 'name', { min: 2, max: 120 });
  const programRef = optStr(o, 'program', { max: 80 }) ?? optStr(o, 'program_id', { max: 80 }) ?? 'the-school';
  const program = await findProgram(ctx, programRef);
  if (!program) throw badRequest('invalid_program', 'No such program. See GET /api/programs.');
  const whatTeach = reqStr(o, 'what_teach', { min: 10, max: 4000 });
  const app = {
    bio: optStr(o, 'bio', { max: 4000 }) ?? '',
    links: optUrlList(o, 'links') ?? [],
    format: optStr(o, 'format', { max: 200 }) ?? '',
    audience: optStr(o, 'audience', { max: 1000 }) ?? '',
    when_pref: optStr(o, 'when_pref', { max: 500 }) ?? '',
  };
  await rateLimit(ctx, `apply:ip:${ctx.ip}`, 5, 3600);
  await rateLimit(ctx, `apply:email:${email}`, 3, 86400);
  const id = newId('app');
  const now = nowIso(ctx);
  const reviewers = await reviewerEmails(ctx, program.id);
  await ctx.db.batch([
    stmt(
      ctx.db,
      `INSERT INTO applications (id, email, name, program_id, bio, links, what_teach, format, audience, when_pref, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id, email, name, program.id, app.bio, JSON.stringify(app.links), whatTeach, app.format, app.audience, app.when_pref, now, now,
    ),
    emailStmt(ctx, email, `We got your application to teach at ${program.name}`, `Hi ${name},\n\nThanks for applying to teach with ${program.name} at The School. A steward will read it and reply by email.\n\nThe School · 29 Nassau Ave, Brooklyn`, 'application_received'),
    ...reviewers.map((to) =>
      emailStmt(ctx, to, `New application to teach: ${name}`, `${name} applied to teach with ${program.name}.\n\nReview it: ${ctx.origin}/account/review/\n\n(The application text was written by the applicant.)`, 'application_submitted'),
    ),
    auditStmt(ctx, 'application.create', 'application', id),
  ]);
  return { application_id: id, status: 'pending', program: { slug: program.slug, name: program.name } };
}

/** GET /api/admin/applications?status= (default pending) */
export async function listApplications(ctx: Ctx, q: { status?: unknown }) {
  const { programIds } = await requireManager(ctx);
  const status = q.status ? String(q.status) : 'pending';
  const params: unknown[] = [];
  let where = status === 'all' ? '1 = 1' : 'a.status = ?1';
  if (status !== 'all') params.push(status);
  if (programIds) {
    params.push(JSON.stringify(programIds));
    where += ` AND a.program_id IN (SELECT value FROM json_each(?${params.length}))`;
  }
  const rows = await all(
    ctx.db,
    `SELECT a.*, p.slug AS program_slug, p.name AS program_name, d.email AS decided_by_email
     FROM applications a JOIN programs p ON p.id = a.program_id LEFT JOIN users d ON d.id = a.decided_by
     WHERE ${where} ORDER BY a.created_at`,
    ...params,
  );
  return rows.map((a) => ({
    id: a.id,
    name: a.name,
    email: a.email,
    program: { id: a.program_id, slug: a.program_slug, name: a.program_name },
    bio: a.bio,
    links: parseJson(a.links, []),
    what_teach: a.what_teach,
    format: a.format,
    audience: a.audience,
    when_pref: a.when_pref,
    status: a.status,
    decision_note: a.decision_note,
    decided_by: a.decided_by_email,
    decided_at: a.decided_at,
    created_at: a.created_at,
    is_sample: !!a.is_sample,
  }));
}

async function uniqueInstructorSlug(ctx: Ctx, name: string): Promise<string> {
  const base = slugify(name, 40);
  for (let i = 0; i < 20; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    if (!(await first(ctx.db, 'SELECT 1 AS x FROM instructors WHERE slug = ?', slug))) return slug;
  }
  return `${base}-${newId('x').slice(2, 8)}`;
}

/** POST /api/admin/applications/:id/decision {decision: approve|decline, note} */
export async function decideApplication(ctx: Ctx, id: string, input: unknown) {
  const o = asObject(input);
  const a = await first<Record<string, any>>(ctx.db, 'SELECT * FROM applications WHERE id = ?', id);
  if (!a) throw notFound('No such application.');
  await requireProgramManager(ctx, a.program_id);
  const raw = reqStr(o, 'decision', { max: 20 }).toLowerCase();
  const decision = raw === 'approve' || raw === 'approved' ? 'approved' : raw === 'decline' || raw === 'declined' ? 'declined' : null;
  if (!decision) throw badRequest('invalid_field', 'decision must be "approve" or "decline".');
  const note = optStr(o, 'note', { max: 2000 }) ?? '';
  if (a.status !== 'pending') throw conflict('invalid_status', `This application was already ${a.status}.`);
  const now = nowIso(ctx);
  const n = await run(
    ctx.db,
    "UPDATE applications SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
    decision,
    ctx.user!.id,
    note,
    now,
    now,
    id,
  );
  if (n !== 1) throw conflict('invalid_status', 'Someone decided this application just now.');
  const program = await findProgram(ctx, a.program_id);
  if (decision === 'declined') {
    await queueEmail(ctx, a.email, `Your application to teach at ${program?.name}`, `Hi ${a.name},\n\nThank you for applying. ${program?.name} isn't able to take this on right now.${note ? `\n\n${note}` : ''}\n\nThe School`, 'application_declined');
    await audit(ctx, 'application.decline', 'application', id, { note });
    return { application_id: id, status: 'declined' };
  }
  const user = await upsertUser(ctx, a.email, a.name, 'instructor');
  let ins = await first<{ slug: string; status: string }>(ctx.db, 'SELECT slug, status FROM instructors WHERE user_id = ?', user.id);
  if (!ins) {
    const slug = await uniqueInstructorSlug(ctx, a.name);
    await run(
      ctx.db,
      'INSERT INTO instructors (user_id, slug, display_name, bio, links, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      user.id,
      slug,
      a.name,
      a.bio ?? '',
      a.links ?? '[]',
      'active',
      now,
      now,
    );
    ins = { slug, status: 'active' };
  } else if (ins.status !== 'active') {
    await run(ctx.db, "UPDATE instructors SET status = 'active', updated_at = ? WHERE user_id = ?", now, user.id);
  }
  const token = await createLoginToken(ctx, a.email, 'invite');
  await queueEmail(
    ctx,
    a.email,
    `You're approved to teach at ${program?.name}`,
    `Hi ${a.name},\n\nGood news: ${program?.name} approved your application to teach at The School.${note ? `\n\n${note}` : ''}\n\nSign in to set up your profile and post your first class (this link works once, for 72 hours):\n${loginUrl(ctx, token)}\n\nEvery class is reviewed by a steward before it's listed.\n\nThe School · 29 Nassau Ave, Brooklyn`,
    'application_approved',
  );
  await audit(ctx, 'application.approve', 'application', id, { user_id: user.id, instructor_slug: ins.slug });
  return { application_id: id, status: 'approved', user_id: user.id, instructor_slug: ins.slug };
}
