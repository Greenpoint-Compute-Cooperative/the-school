import type { Ctx, Role, User } from './ctx.ts';
import { audit, nowIso, queueEmail, rateLimit } from './ctx.ts';
import { all, first, run } from './db.ts';
import type { Env } from './env.ts';
import { adminEmails, devMode, INVITE_TOKEN_HOURS, SIGNIN_TOKEN_MINUTES, WEB_SESSION_DAYS } from './env.ts';
import { ApiError, forbidden, unauthorized } from './errors.ts';
import { newId, randomToken, sha256Hex } from './util.ts';
import type { Obj } from './validate.ts';
import { optStr, optUrl, optUrlList, reqEmail } from './validate.ts';

export const SESSION_COOKIE = 'school_session';

// ---- tokens ----

export async function createLoginToken(ctx: Ctx, email: string, purpose: 'signin' | 'invite'): Promise<string> {
  const raw = randomToken(32);
  const ttlMs = purpose === 'invite' ? INVITE_TOKEN_HOURS * 3600000 : SIGNIN_TOKEN_MINUTES * 60000;
  await run(
    ctx.db,
    'INSERT INTO auth_tokens (token_hash, email, purpose, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    await sha256Hex(raw),
    email,
    purpose,
    new Date(ctx.now.getTime() + ttlMs).toISOString(),
    nowIso(ctx),
  );
  return raw;
}

export function loginUrl(ctx: Ctx, rawToken: string): string {
  return `${ctx.origin}/api/auth/verify?token=${encodeURIComponent(rawToken)}`;
}

/** POST /api/auth/request-link */
export async function requestLink(ctx: Ctx, input: Obj): Promise<{ ok: true; dev_link?: string }> {
  const email = reqEmail(input);
  await rateLimit(ctx, `link:ip:${ctx.ip}`, 10, 600);
  await rateLimit(ctx, `link:email:${email}`, 5, 600);
  const token = await createLoginToken(ctx, email, 'signin');
  const link = loginUrl(ctx, token);
  await queueEmail(
    ctx,
    email,
    'Your sign-in link for The School',
    `Here is your link to sign in to The School's class site:\n\n${link}\n\nIt works once and expires in ${SIGNIN_TOKEN_MINUTES} minutes. If you didn't ask for it, ignore this email.\n\nThe School · 29 Nassau Ave, Brooklyn`,
    'signin',
  );
  return devMode(ctx.env) ? { ok: true, dev_link: link } : { ok: true };
}

/** Upsert a user by email, applying ADMIN_EMAILS. `promote` only ever raises a role (member < instructor < admin). */
export async function upsertUser(ctx: Ctx, email: string, name: string | null, promote?: Role): Promise<User> {
  const rank: Record<Role, number> = { member: 0, instructor: 1, admin: 2 };
  let role: Role = promote ?? 'member';
  if (adminEmails(ctx.env).has(email)) role = 'admin';
  const existing = await first<User>(ctx.db, 'SELECT id, email, name, role FROM users WHERE email = ?', email);
  if (existing) {
    const newRole = rank[role] > rank[existing.role] ? role : existing.role;
    const newName = existing.name || name || '';
    if (newRole !== existing.role || newName !== existing.name) {
      await run(ctx.db, 'UPDATE users SET role = ?, name = ? WHERE id = ?', newRole, newName, existing.id);
    }
    return { ...existing, role: newRole, name: newName };
  }
  const id = newId('usr');
  await run(ctx.db, 'INSERT INTO users (id, email, name, role, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING', id, email, name ?? '', role, nowIso(ctx));
  const row = await first<User>(ctx.db, 'SELECT id, email, name, role FROM users WHERE email = ?', email);
  if (!row) throw new ApiError(500, 'internal', 'Could not create user.');
  return row;
}

/** GET /api/auth/verify — consumes the token (single use) and opens a web session. */
export async function verifyLoginToken(ctx: Ctx, rawToken: string): Promise<{ user: User; sessionToken: string; maxAge: number }> {
  if (!rawToken || rawToken.length > 200) throw new ApiError(400, 'invalid_token', 'This sign-in link is not valid.');
  const used = await first<{ email: string; purpose: string }>(
    ctx.db,
    'UPDATE auth_tokens SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1 RETURNING email, purpose',
    nowIso(ctx),
    await sha256Hex(rawToken),
  );
  if (!used) throw new ApiError(400, 'invalid_token', 'This sign-in link has expired or was already used. Ask for a new one.');
  const user = await upsertUser(ctx, used.email, null);
  const sessionToken = randomToken(32);
  const maxAge = WEB_SESSION_DAYS * 86400;
  await run(
    ctx.db,
    'INSERT INTO web_sessions (id_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    await sha256Hex(sessionToken),
    user.id,
    new Date(ctx.now.getTime() + maxAge * 1000).toISOString(),
    nowIso(ctx),
  );
  await audit({ ...ctx, user }, 'auth.sign_in', 'user', user.id, { purpose: used.purpose });
  return { user, sessionToken, maxAge };
}

export async function userFromSessionToken(env: Env, db: D1Database, raw: string | undefined, now: Date): Promise<User | null> {
  if (!raw || raw.length > 200) return null;
  const row = await first<User>(
    db,
    `SELECT u.id, u.email, u.name, u.role FROM web_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ? AND s.expires_at > ?`,
    await sha256Hex(raw),
    now.toISOString(),
  );
  if (!row) return null;
  if (row.role !== 'admin' && adminEmails(env).has(row.email)) {
    await run(db, "UPDATE users SET role = 'admin' WHERE id = ?", row.id);
    row.role = 'admin';
  }
  return row;
}

export async function endSession(db: D1Database, raw: string | undefined): Promise<void> {
  if (raw) await run(db, 'DELETE FROM web_sessions WHERE id_hash = ?', await sha256Hex(raw));
}

// ---- permissions ----

export function requireUser(ctx: Ctx): User {
  if (!ctx.user) throw unauthorized();
  return ctx.user;
}

export const isAdmin = (ctx: Ctx) => ctx.user?.role === 'admin';

export interface InstructorRow {
  user_id: string;
  slug: string;
  display_name: string;
  bio: string;
  photo_url: string | null;
  links: string;
  stripe_account_id: string | null;
  payouts_enabled: number;
  status: string;
  is_sample: number;
}

export async function requireInstructor(ctx: Ctx): Promise<{ user: User; instructor: InstructorRow }> {
  const user = requireUser(ctx);
  const instructor = await first<InstructorRow>(ctx.db, 'SELECT * FROM instructors WHERE user_id = ?', user.id);
  if (!instructor || instructor.status !== 'active' || (user.role !== 'instructor' && user.role !== 'admin')) {
    throw forbidden('Only approved instructors can do this. Apply to teach first.');
  }
  return { user, instructor };
}

export async function stewardProgramIds(ctx: Ctx): Promise<string[]> {
  if (!ctx.user) return [];
  const rows = await all<{ program_id: string }>(ctx.db, 'SELECT program_id FROM program_stewards WHERE user_id = ?', ctx.user.id);
  return rows.map((r) => r.program_id);
}

/** Admins manage everything; stewards manage their programs. Returns null scope for admins (= all programs). */
export async function requireManager(ctx: Ctx): Promise<{ user: User; admin: boolean; programIds: string[] | null }> {
  const user = requireUser(ctx);
  if (user.role === 'admin') return { user, admin: true, programIds: null };
  const programIds = await stewardProgramIds(ctx);
  if (programIds.length === 0) throw forbidden('Only program stewards and admins can do this.');
  return { user, admin: false, programIds };
}

export async function canManageProgram(ctx: Ctx, programId: string): Promise<boolean> {
  if (!ctx.user) return false;
  if (ctx.user.role === 'admin') return true;
  const row = await first(ctx.db, 'SELECT 1 AS ok FROM program_stewards WHERE user_id = ? AND program_id = ?', ctx.user.id, programId);
  return !!row;
}

export async function requireProgramManager(ctx: Ctx, programId: string): Promise<User> {
  const user = requireUser(ctx);
  if (!(await canManageProgram(ctx, programId))) throw forbidden("Only this program's stewards and admins can do this.");
  return user;
}

export function requireAdmin(ctx: Ctx): User {
  const user = requireUser(ctx);
  if (user.role !== 'admin') throw forbidden('Only admins can do this.');
  return user;
}

/** Emails of a program's stewards plus all admins (for review notifications). */
export async function reviewerEmails(ctx: Ctx, programId: string): Promise<string[]> {
  const rows = await all<{ email: string }>(
    ctx.db,
    `SELECT u.email FROM program_stewards ps JOIN users u ON u.id = ps.user_id WHERE ps.program_id = ?
     UNION SELECT email FROM users WHERE role = 'admin'`,
    programId,
  );
  const set = new Set(rows.map((r) => r.email));
  for (const e of adminEmails(ctx.env)) set.add(e);
  return [...set];
}

/** GET /api/me */
export async function me(ctx: Ctx) {
  if (!ctx.user) return { user: null };
  const u = ctx.user;
  const programs = await all(
    ctx.db,
    u.role === 'admin'
      ? 'SELECT id, slug, name FROM programs ORDER BY name'
      : 'SELECT p.id, p.slug, p.name FROM program_stewards ps JOIN programs p ON p.id = ps.program_id WHERE ps.user_id = ? ORDER BY p.name',
    ...(u.role === 'admin' ? [] : [u.id]),
  );
  const ins = await first<InstructorRow>(ctx.db, 'SELECT * FROM instructors WHERE user_id = ?', u.id);
  return {
    user: { id: u.id, email: u.email, name: u.name, role: u.role },
    is_admin: u.role === 'admin',
    can_review: u.role === 'admin' || programs.length > 0,
    steward_of: u.role === 'admin' ? [] : programs,
    manages_programs: programs,
    instructor: ins
      ? {
          slug: ins.slug,
          display_name: ins.display_name,
          bio: ins.bio,
          photo_url: ins.photo_url,
          links: JSON.parse(ins.links || '[]'),
          status: ins.status,
          payouts: { account_connected: !!ins.stripe_account_id, payouts_enabled: !!ins.payouts_enabled },
        }
      : null,
  };
}

/** PUT /api/me/profile */
export async function updateProfile(ctx: Ctx, input: Obj) {
  const checkUrlList = optUrlList;
  const optUrlFn = optUrl;
  const user = requireUser(ctx);
  const name = optStr(input, 'name', { max: 120 });
  if (name !== undefined) await run(ctx.db, 'UPDATE users SET name = ? WHERE id = ?', name, user.id);
  const ins = await first<InstructorRow>(ctx.db, 'SELECT * FROM instructors WHERE user_id = ?', user.id);
  const touchesInstructor = ['display_name', 'bio', 'photo_url', 'links'].some((k) => input[k] !== undefined);
  if (touchesInstructor) {
    if (!ins) throw forbidden('Only instructors have a public profile.');
    const display = optStr(input, 'display_name', { min: 2, max: 80 });
    const bio = optStr(input, 'bio', { max: 4000 });
    const photo = optUrlFn(input, 'photo_url');
    const links = checkUrlList(input, 'links');
    await run(
      ctx.db,
      `UPDATE instructors SET display_name = COALESCE(?, display_name), bio = COALESCE(?, bio),
         photo_url = CASE WHEN ? = 1 THEN ? ELSE photo_url END, links = COALESCE(?, links), updated_at = ? WHERE user_id = ?`,
      display ?? null,
      input.bio === '' ? '' : (bio ?? null),
      photo !== undefined ? 1 : 0,
      photo ?? null,
      links ? JSON.stringify(links) : null,
      nowIso(ctx),
      user.id,
    );
  }
  const fresh = await first<User>(ctx.db, 'SELECT id, email, name, role FROM users WHERE id = ?', user.id);
  return me({ ...ctx, user: fresh });
}
