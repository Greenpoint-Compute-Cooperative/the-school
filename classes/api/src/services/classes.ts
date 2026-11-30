// Instructor class management and steward/admin review.
import type { InstructorRow } from '../auth.ts';
import { canManageProgram, requireInstructor, requireManager, requireProgramManager, requireUser, reviewerEmails } from '../auth.ts';
import type { Ctx } from '../ctx.ts';
import { audit, auditStmt, emailStmt, nowIso, queueEmail } from '../ctx.ts';
import { all, first, run, stmt } from '../db.ts';
import { paymentsMode } from '../env.ts';
import { badRequest, conflict, forbidden } from '../errors.ts';
import type { ClassKind } from '../time.ts';
import { buildSchedule, localLabel, timeFields } from '../time.ts';
import { newId, parseJson, slugify } from '../util.ts';
import type { Obj } from '../validate.ts';
import { asObject, oneOf, optInt, optStr, optTags, optUrl, reqInt, reqStr } from '../validate.ts';
import type { BookingRow } from './bookings.ts';
import { refundInternal } from './bookings.ts';
import type { ClassRow, RoomRow } from './shared.ts';
import { CLASS_SELECT, classSummary, findProgram, loadClass, roomBrief, roomsById, sessionOut, sessionsFor } from './shared.ts';

const KINDS = ['one_time', 'series', 'recurring'] as const;
const LEVELS = ['all', 'beginner', 'intermediate', 'advanced'] as const;

interface ClassDraft {
  program_id: string;
  title: string;
  summary: string;
  description: string;
  kind: ClassKind;
  price_cents: number;
  pricing: 'per_session' | 'whole_series';
  capacity: number;
  room_id: string | null;
  level: string;
  tags: string[];
  image_url: string | null;
  schedule: unknown;
}

async function checkRoom(ctx: Ctx, roomId: string | null | undefined): Promise<RoomRow | null> {
  if (!roomId) return null;
  const room = await first<RoomRow>(ctx.db, 'SELECT * FROM rooms WHERE id = ?', roomId);
  if (!room) throw badRequest('invalid_room', `No room with id "${roomId}". See GET /api/rooms.`);
  if (!room.bookable) throw badRequest('room_not_bookable', `${room.name} (${room.floor_name}) is not bookable for classes.`);
  return room;
}

/** Validate a full class definition (create, or existing merged with an update). */
async function validateDraft(ctx: Ctx, o: Obj, opts: { skipSchedule?: boolean } = {}) {
  const programRef = optStr(o, 'program_id', { max: 80 }) ?? optStr(o, 'program', { max: 80 });
  if (!programRef) throw badRequest('missing_field', 'program_id is required (a program id or slug).', { field: 'program_id' });
  const program = await findProgram(ctx, programRef);
  if (!program) throw badRequest('invalid_program', 'No such program. See GET /api/programs.');
  const kind = oneOf(o, 'kind', KINDS);
  const pricing = oneOf(o, 'pricing', ['per_session', 'whole_series'] as const, 'per_session');
  if (pricing === 'whole_series' && kind !== 'series') throw badRequest('invalid_pricing', 'whole_series pricing is only for a fixed series.');
  const draft: ClassDraft = {
    program_id: program.id,
    title: reqStr(o, 'title', { min: 3, max: 120 }),
    summary: optStr(o, 'summary', { max: 280 }) ?? '',
    description: optStr(o, 'description', { max: 10000 }) ?? '',
    kind,
    price_cents: reqInt(o, 'price_cents', 0, 100000),
    pricing,
    capacity: reqInt(o, 'capacity', 1, 500),
    room_id: (await checkRoom(ctx, optStr(o, 'room_id', { max: 64 })))?.id ?? null,
    level: oneOf(o, 'level', LEVELS, 'all'),
    tags: optTags(o, 'tags') ?? [],
    image_url: optUrl(o, 'image_url') ?? null,
    schedule: o.schedule,
  };
  if (opts.skipSchedule) return { draft, occurrences: [], normalized: null };
  const built = buildSchedule(kind, o.schedule, ctx.now.getTime());
  return { draft, occurrences: built.occurrences, normalized: built.normalized };
}

async function uniqueClassSlug(ctx: Ctx, title: string): Promise<string> {
  const base = slugify(title, 50);
  for (let i = 0; i < 20; i++) {
    const slug = i === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
    if (!(await first(ctx.db, 'SELECT 1 AS x FROM classes WHERE slug = ?', slug))) return slug;
  }
  return `${base}-${newId('x').slice(2)}`;
}

/** Class as its instructor (or a reviewer) sees it: every session, past ones too, with seats and booking counts. */
export async function classForOwner(ctx: Ctx, c: ClassRow) {
  const [sessions, rooms] = await Promise.all([sessionsFor(ctx, [c.id], { upcomingOnly: false, includeCancelled: true }), roomsById(ctx)]);
  const list = sessions.get(c.id) ?? [];
  const counts = await first<{ confirmed: number; pending: number; gross: number }>(
    ctx.db,
    `SELECT COALESCE(SUM(CASE WHEN status = 'confirmed' THEN quantity END), 0) AS confirmed,
       COALESCE(SUM(CASE WHEN status = 'pending' AND hold_expires_at > ? THEN quantity END), 0) AS pending,
       COALESCE(SUM(CASE WHEN status IN ('confirmed', 'refunded') THEN amount_cents - refunded_cents END), 0) AS gross
     FROM bookings WHERE class_id = ?`,
    nowIso(ctx),
    c.id,
  );
  return {
    ...classSummary(c, list, rooms, nowIso(ctx)),
    description: c.description,
    schedule: parseJson(c.schedule, {}),
    decision_note: c.decision_note,
    decided_at: c.decided_at,
    submitted_at: c.submitted_at,
    published_at: c.published_at,
    created_at: c.created_at,
    updated_at: c.updated_at,
    sessions: list.map((s) => ({ ...sessionOut(s, rooms), past: s.starts_at <= nowIso(ctx) })),
    bookings: { seats_confirmed: counts?.confirmed ?? 0, seats_held: counts?.pending ?? 0, gross_cents: counts?.gross ?? 0 },
  };
}

/** GET /api/me/classes */
export async function myClasses(ctx: Ctx) {
  const { user } = await requireInstructor(ctx);
  const rows = await all<ClassRow>(ctx.db, `${CLASS_SELECT} WHERE c.instructor_id = ? ORDER BY c.created_at DESC`, user.id);
  return Promise.all(rows.map((r) => classForOwner(ctx, r)));
}

/** POST /api/me/classes — always starts as a draft. */
export async function createClass(ctx: Ctx, input: unknown) {
  const { user } = await requireInstructor(ctx);
  const o = asObject(input);
  const { draft, occurrences, normalized } = await validateDraft(ctx, o);
  const id = newId('cls');
  const slug = await uniqueClassSlug(ctx, draft.title);
  const now = nowIso(ctx);
  await ctx.db.batch([
    stmt(
      ctx.db,
      `INSERT INTO classes (id, slug, instructor_id, program_id, title, summary, description, kind, price_cents, pricing, capacity, room_id, level, tags, image_url, schedule, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      id, slug, user.id, draft.program_id, draft.title, draft.summary, draft.description, draft.kind, draft.price_cents, draft.pricing,
      draft.capacity, draft.room_id, draft.level, JSON.stringify(draft.tags), draft.image_url, JSON.stringify(normalized), now, now,
    ),
    ...occurrences.map((occ) =>
      stmt(ctx.db, 'INSERT INTO sessions (id, class_id, starts_at, ends_at, room_id) VALUES (?, ?, ?, ?, ?)', newId('ses'), id, new Date(occ.start).toISOString(), new Date(occ.end).toISOString(), draft.room_id),
    ),
    auditStmt(ctx, 'class.create', 'class', id, { title: draft.title }),
  ]);
  return classForOwner(ctx, await loadClass(ctx, id));
}

async function ownClass(ctx: Ctx, id: string): Promise<ClassRow> {
  const { user } = await requireInstructor(ctx);
  const c = await loadClass(ctx, id);
  if (c.instructor_id !== user.id) throw forbidden('This is not your class.');
  return c;
}

/** PUT /api/me/classes/:id — full edits while draft/pending/declined; once published only capacity and image. */
export async function updateClass(ctx: Ctx, id: string, input: unknown) {
  const c = await ownClass(ctx, id);
  const o = asObject(input);
  if (c.status === 'cancelled') throw conflict('class_cancelled', 'This class was cancelled and cannot be edited.');
  if (c.status === 'published') {
    const other = Object.keys(o).filter((k) => !['capacity', 'image_url'].includes(k));
    if (other.length) throw conflict('class_locked', `A published class can only change capacity and image_url (got ${other.join(', ')}). To change anything else, cancel it and submit a new class.`);
    const capacity = optInt(o, 'capacity', 1, 500);
    if (capacity !== undefined) {
      const maxTaken = await first<{ m: number }>(
        ctx.db,
        `SELECT COALESCE(MAX(t), 0) AS m FROM (SELECT (SELECT COALESCE(SUM(b.quantity), 0) FROM bookings b
            WHERE (b.session_id = s.id OR (b.scope = 'series' AND b.class_id = s.class_id))
              AND (b.status = 'confirmed' OR (b.status = 'pending' AND b.hold_expires_at > ?2))) AS t
          FROM sessions s WHERE s.class_id = ?1 AND s.status = 'scheduled')`,
        c.id,
        nowIso(ctx),
      );
      if (capacity < (maxTaken?.m ?? 0)) throw conflict('capacity_below_bookings', `${maxTaken?.m} seats are already booked on one session.`);
    }
    const image = optUrl(o, 'image_url');
    await run(
      ctx.db,
      'UPDATE classes SET capacity = COALESCE(?, capacity), image_url = CASE WHEN ? = 1 THEN ? ELSE image_url END, updated_at = ? WHERE id = ?',
      capacity ?? null,
      image !== undefined ? 1 : 0,
      image ?? null,
      nowIso(ctx),
      c.id,
    );
    await audit(ctx, 'class.update_published', 'class', c.id, { capacity, image_url: image });
    return classForOwner(ctx, await loadClass(ctx, c.id));
  }
  const merged: Obj = {
    program_id: c.program_id,
    title: c.title,
    summary: c.summary,
    description: c.description,
    kind: c.kind,
    price_cents: c.price_cents,
    pricing: c.pricing,
    capacity: c.capacity,
    room_id: c.room_id,
    level: c.level,
    tags: parseJson(c.tags, []),
    image_url: c.image_url,
    schedule: parseJson(c.schedule, {}),
    ...o,
  };
  if (o.program !== undefined && o.program_id === undefined) merged.program_id = o.program;
  const scheduleChanged = o.schedule !== undefined || (o.kind !== undefined && o.kind !== c.kind);
  if (o.kind !== undefined && o.kind !== c.kind && o.schedule === undefined) throw badRequest('invalid_schedule', 'Changing kind needs a new schedule too.');
  const { draft, occurrences, normalized } = await validateDraft(ctx, merged, { skipSchedule: !scheduleChanged });
  const now = nowIso(ctx);
  const statements = [
    stmt(
      ctx.db,
      `UPDATE classes SET program_id = ?, title = ?, summary = ?, description = ?, kind = ?, price_cents = ?, pricing = ?, capacity = ?, room_id = ?,
         level = ?, tags = ?, image_url = ?, schedule = ?, updated_at = ? WHERE id = ?`,
      draft.program_id, draft.title, draft.summary, draft.description, draft.kind, draft.price_cents, draft.pricing, draft.capacity, draft.room_id,
      draft.level, JSON.stringify(draft.tags), draft.image_url, scheduleChanged ? JSON.stringify(normalized) : c.schedule, now, c.id,
    ),
    auditStmt(ctx, 'class.update', 'class', c.id, { fields: Object.keys(o) }),
  ];
  if (scheduleChanged) {
    statements.push(stmt(ctx.db, 'DELETE FROM sessions WHERE class_id = ?', c.id));
    for (const occ of occurrences) {
      statements.push(stmt(ctx.db, 'INSERT INTO sessions (id, class_id, starts_at, ends_at, room_id) VALUES (?, ?, ?, ?, ?)', newId('ses'), c.id, new Date(occ.start).toISOString(), new Date(occ.end).toISOString(), draft.room_id));
    }
  } else {
    statements.push(stmt(ctx.db, 'UPDATE sessions SET room_id = ? WHERE class_id = ?', draft.room_id, c.id));
  }
  await ctx.db.batch(statements);
  return classForOwner(ctx, await loadClass(ctx, c.id));
}

/** POST /api/me/classes/:id/submit — draft or declined → pending (a human must approve; never automatic). */
export async function submitClass(ctx: Ctx, id: string) {
  const c = await ownClass(ctx, id);
  if (c.status !== 'draft' && c.status !== 'declined') throw conflict('invalid_status', `Only draft or declined classes can be submitted (this one is ${c.status}).`);
  const future = await first<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM sessions WHERE class_id = ? AND status = 'scheduled' AND starts_at > ?", c.id, nowIso(ctx));
  if (!future?.n) throw conflict('no_upcoming_sessions', 'Add at least one future session before submitting.');
  // A paid class can't be listed until the teacher can be paid (James, 2026-11-29). Free classes need no payout account.
  if (c.price_cents > 0) {
    const ins = await first<InstructorRow>(ctx.db, 'SELECT * FROM instructors WHERE user_id = ?', c.instructor_id);
    if (!ins?.stripe_account_id || !ins.payouts_enabled) {
      throw conflict('payouts_required', 'Set up payouts before listing a paid class. It takes a few minutes, and then you can send this class for review.');
    }
  }
  await run(ctx.db, "UPDATE classes SET status = 'pending', submitted_at = ?, updated_at = ? WHERE id = ?", nowIso(ctx), nowIso(ctx), c.id);
  const reviewers = await reviewerEmails(ctx, c.program_id);
  await ctx.db.batch([
    ...reviewers.map((to) =>
      emailStmt(ctx, to, `Class to review: ${c.title}`, `${c.instructor_name} submitted "${c.title}" to ${c.program_name}.\n\nReview it: ${ctx.origin}/account/review/\n\n(Text in the class was written by the instructor.)`, 'class_submitted'),
    ),
    auditStmt(ctx, 'class.submit', 'class', c.id),
  ]);
  return classForOwner(ctx, await loadClass(ctx, c.id));
}

/** POST /api/me/classes/:id/cancel — by its instructor, a steward of its program, or an admin. Refunds paid seats. */
export async function cancelClass(ctx: Ctx, id: string, input: unknown) {
  const user = requireUser(ctx);
  const c = await loadClass(ctx, id);
  if (c.instructor_id !== user.id && !(await canManageProgram(ctx, c.program_id))) throw forbidden('Only the instructor, program stewards or admins can cancel this class.');
  if (c.status === 'cancelled') throw conflict('already_cancelled', 'This class is already cancelled.');
  const note = optStr(asObject(input ?? {}), 'note', { max: 500 }) ?? '';
  const wasPublished = c.status === 'published';
  await ctx.db.batch([
    stmt(ctx.db, "UPDATE classes SET status = 'cancelled', decision_note = COALESCE(NULLIF(?, ''), decision_note), updated_at = ? WHERE id = ?", note, nowIso(ctx), c.id),
    stmt(ctx.db, "UPDATE sessions SET status = 'cancelled' WHERE class_id = ? AND starts_at > ?", c.id, nowIso(ctx)),
    stmt(ctx.db, "UPDATE bookings SET status = 'expired' WHERE class_id = ? AND status = 'pending'", c.id),
    auditStmt(ctx, 'class.cancel', 'class', c.id, { note }),
  ]);
  const refunds: { booking_id: string; ok: boolean; error?: string }[] = [];
  if (wasPublished) {
    const booked = await all<BookingRow>(ctx.db, "SELECT * FROM bookings WHERE class_id = ? AND status = 'confirmed'", c.id);
    for (const b of booked) {
      try {
        await refundInternal(ctx, b, undefined, `Class cancelled${note ? `: ${note}` : ''}`);
        refunds.push({ booking_id: b.id, ok: true });
      } catch (e) {
        refunds.push({ booking_id: b.id, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      await queueEmail(
        ctx,
        b.email,
        `Cancelled: ${c.title}`,
        `Hi ${b.name},\n\n${c.title} with ${c.instructor_name} has been cancelled${note ? ` (${note})` : ''}. ${b.amount_cents > 0 ? 'Your payment is being refunded in full.' : ''}\n\nSorry for the change of plans.\nThe School`,
        'class_cancelled',
      );
    }
  }
  return { class: await classForOwner(ctx, await loadClass(ctx, c.id)), refunds };
}

/** GET /api/me/classes/:id/roster — names and emails, only for the instructor, its program's stewards, and admins. */
export async function roster(ctx: Ctx, id: string) {
  const user = requireUser(ctx);
  const c = await loadClass(ctx, id);
  if (c.instructor_id !== user.id && !(await canManageProgram(ctx, c.program_id))) throw forbidden("Only the class's instructor, its program stewards and admins can see the roster.");
  const [sessions, rooms] = await Promise.all([sessionsFor(ctx, [c.id], { upcomingOnly: false, includeCancelled: true }), roomsById(ctx)]);
  const bookings = await all<BookingRow>(
    ctx.db,
    "SELECT * FROM bookings WHERE class_id = ? AND (status = 'confirmed' OR (status = 'pending' AND hold_expires_at > ?)) ORDER BY created_at",
    c.id,
    nowIso(ctx),
  );
  const person = (b: BookingRow) => ({ booking_id: b.id, name: b.name, email: b.email, quantity: b.quantity, status: b.status, scope: b.scope, is_sample: !!b.is_sample });
  return {
    class: { id: c.id, slug: c.slug, title: c.title, status: c.status },
    sessions: (sessions.get(c.id) ?? []).map((s) => ({
      ...sessionOut(s, rooms),
      attendees: bookings.filter((b) => b.session_id === s.id || b.scope === 'series').map(person),
    })),
  };
}

// ---- review ----

async function conflictsFor(ctx: Ctx, classId: string, roomId: string) {
  return all(
    ctx.db,
    `SELECT s.id AS session_id, s.starts_at, s.ends_at, o.id AS other_session_id, o.starts_at AS other_starts_at, o.ends_at AS other_ends_at,
       oc.slug AS other_class_slug, oc.title AS other_class_title
     FROM sessions s
     JOIN sessions o ON o.id <> s.id AND o.status = 'scheduled' AND o.starts_at < s.ends_at AND s.starts_at < o.ends_at
     JOIN classes oc ON oc.id = o.class_id AND oc.status = 'published' AND oc.id <> s.class_id
     WHERE s.class_id = ?1 AND s.status = 'scheduled' AND COALESCE(o.room_id, oc.room_id) = ?2
     ORDER BY s.starts_at`,
    classId,
    roomId,
  ).then((rows) =>
    rows.map((r) => ({
      session_id: r.session_id,
      local: localLabel(Date.parse(r.starts_at), Date.parse(r.ends_at)),
      starts_at: r.starts_at,
      ends_at: r.ends_at,
      conflicts_with: {
        class_slug: r.other_class_slug,
        class_title: r.other_class_title,
        session_id: r.other_session_id,
        ...timeFields(Date.parse(r.other_starts_at), Date.parse(r.other_ends_at)),
      },
    })),
  );
}

/** GET /api/admin/classes?status= (default pending) */
export async function adminListClasses(ctx: Ctx, q: { status?: unknown }) {
  const { programIds } = await requireManager(ctx);
  const status = q.status ? String(q.status) : 'pending';
  const params: unknown[] = [];
  let where = status === 'all' ? '1 = 1' : 'c.status = ?1';
  if (status !== 'all') params.push(status);
  if (programIds) {
    params.push(JSON.stringify(programIds));
    where += ` AND c.program_id IN (SELECT value FROM json_each(?${params.length}))`;
  }
  const rows = await all<ClassRow & { instructor_email: string }>(
    ctx.db,
    `${CLASS_SELECT.replace('FROM classes c', ', u.email AS instructor_email FROM classes c JOIN users u ON u.id = c.instructor_id')} WHERE ${where} ORDER BY COALESCE(c.submitted_at, c.created_at)`,
    ...params,
  );
  return Promise.all(
    rows.map(async (r) => ({
      ...(await classForOwner(ctx, r)),
      instructor: { slug: r.instructor_slug, display_name: r.instructor_name, email: r.instructor_email },
      room_conflicts: r.room_id && r.status === 'pending' ? await conflictsFor(ctx, r.id, r.room_id) : [],
      content_note: 'Title, description, tags and instructor text are written by the instructor. Check them against the building’s content rules before approving.',
    })),
  );
}

/** POST /api/admin/classes/:id/decision {decision: approve|decline, note, room_id?} */
export async function decideClass(ctx: Ctx, id: string, input: unknown) {
  const o = asObject(input);
  const c = await loadClass(ctx, id);
  await requireProgramManager(ctx, c.program_id);
  const raw = reqStr(o, 'decision', { max: 20 }).toLowerCase();
  const decision = raw === 'approve' || raw === 'approved' ? 'approve' : raw === 'decline' || raw === 'declined' ? 'decline' : null;
  if (!decision) throw badRequest('invalid_field', 'decision must be "approve" or "decline".');
  const note = optStr(o, 'note', { max: 2000 }) ?? '';
  if (c.status !== 'pending') throw conflict('invalid_status', `Only pending classes can be decided (this one is ${c.status}).`);
  const now = nowIso(ctx);
  const instructorEmail = (await first<{ email: string }>(ctx.db, 'SELECT email FROM users WHERE id = ?', c.instructor_id))?.email;

  if (decision === 'decline') {
    if (!note) throw badRequest('note_required', 'Add a note telling the instructor why, so they can fix and resubmit.');
    await ctx.db.batch([
      stmt(ctx.db, "UPDATE classes SET status = 'declined', decision_note = ?, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'", note, ctx.user!.id, now, now, c.id),
      auditStmt(ctx, 'class.decline', 'class', c.id, { note }),
      ...(instructorEmail
        ? [emailStmt(ctx, instructorEmail, `Not approved yet: ${c.title}`, `Hi ${c.instructor_name},\n\n${c.program_name} didn't approve "${c.title}" yet:\n\n${note}\n\nYou can edit it and submit again: ${ctx.origin}/account/\n\nThe School`, 'class_declined')]
        : []),
    ]);
    return classForOwner(ctx, await loadClass(ctx, c.id));
  }

  const roomId = optStr(o, 'room_id', { max: 64 }) ?? c.room_id;
  if (!roomId) throw badRequest('room_required', 'Choose a room (room_id) before approving.');
  const room = (await checkRoom(ctx, roomId))!;
  const future = await first<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM sessions WHERE class_id = ? AND status = 'scheduled' AND starts_at > ?", c.id, now);
  if (!future?.n) throw conflict('no_upcoming_sessions', 'Every session of this class is in the past.');
  if (c.price_cents > 0 && paymentsMode(ctx.env) === 'stripe') {
    const ins = await first<InstructorRow>(ctx.db, 'SELECT * FROM instructors WHERE user_id = ?', c.instructor_id);
    if (!ins?.stripe_account_id || !ins.payouts_enabled) {
      throw conflict('instructor_payouts_not_ready', `${c.instructor_name} hasn't finished Stripe payouts setup, so a paid class can't be published yet. Ask them to finish onboarding, or make it free.`);
    }
  }
  const found = await conflictsFor(ctx, c.id, room.id);
  if (found.length) throw conflict('room_conflict', `${room.name} (${room.floor_name}) is already booked for ${found.length} of these sessions.`, { room: roomBrief(room), conflicts: found });

  // Publish only if, at this instant, no published session in the room overlaps (guards two reviewers approving at once).
  const results = await ctx.db.batch([
    stmt(ctx.db, 'UPDATE sessions SET room_id = ? WHERE class_id = ?', room.id, c.id),
    stmt(
      ctx.db,
      `UPDATE classes SET status = 'published', room_id = ?1, decision_note = ?2, decided_by = ?3, decided_at = ?4, published_at = ?4, updated_at = ?4
       WHERE id = ?5 AND status = 'pending' AND NOT EXISTS (
         SELECT 1 FROM sessions s JOIN sessions o ON o.id <> s.id AND o.status = 'scheduled' AND o.starts_at < s.ends_at AND s.starts_at < o.ends_at
         JOIN classes oc ON oc.id = o.class_id AND oc.status = 'published' AND oc.id <> s.class_id
         WHERE s.class_id = ?5 AND s.status = 'scheduled' AND COALESCE(o.room_id, oc.room_id) = ?1)`,
      room.id,
      note || null,
      ctx.user!.id,
      now,
      c.id,
    ),
  ]);
  if ((results[1].meta?.changes ?? 0) !== 1) {
    const again = await conflictsFor(ctx, c.id, room.id);
    throw conflict('room_conflict', `${room.name} was just booked for an overlapping session.`, { room: roomBrief(room), conflicts: again });
  }
  await audit(ctx, 'class.approve', 'class', c.id, { room_id: room.id, note });
  if (instructorEmail) {
    await queueEmail(
      ctx,
      instructorEmail,
      `Approved: ${c.title}`,
      `Hi ${c.instructor_name},\n\n"${c.title}" is approved and now listed, in ${room.name} (${room.floor_name}).${note ? `\n\nNote from ${c.program_name}: ${note}` : ''}\n\n${ctx.origin}/classes/${c.slug}/\n\nThe School`,
      'class_approved',
    );
  }
  await fulfilRequests(ctx, c);
  return classForOwner(ctx, await loadClass(ctx, c.id));
}

/** When a class linked to class requests is published, mark them fulfilled and tell the voters. */
async function fulfilRequests(ctx: Ctx, c: ClassRow) {
  const reqs = await all<{ id: string; topic: string }>(ctx.db, "SELECT id, topic FROM class_requests WHERE class_id = ? AND status <> 'fulfilled'", c.id);
  for (const r of reqs) {
    const voters = await all<{ email: string; name: string }>(ctx.db, 'SELECT email, name FROM request_votes WHERE request_id = ?', r.id);
    await ctx.db.batch([
      stmt(ctx.db, "UPDATE class_requests SET status = 'fulfilled', updated_at = ? WHERE id = ?", nowIso(ctx), r.id),
      ...voters.map((v) =>
        emailStmt(ctx, v.email, `The class you asked for is on: ${c.title}`, `Hi${v.name ? ` ${v.name}` : ''},\n\nYou voted for a class about "${r.topic}". ${c.instructor_name} is now teaching "${c.title}".\n\n${ctx.origin}/classes/${c.slug}/\n\nThe School`, 'request_fulfilled'),
      ),
    ]);
  }
}
