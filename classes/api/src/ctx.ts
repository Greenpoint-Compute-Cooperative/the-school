import type { Env } from './env.ts';
import { first, run, stmt } from './db.ts';
import { ApiError } from './errors.ts';
import { newId } from './util.ts';

export type Role = 'member' | 'instructor' | 'admin';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
}

/** Everything a service function needs. HTTP routes and MCP tools both build one of these. */
export interface Ctx {
  env: Env;
  db: D1Database;
  now: Date;
  ip: string;
  /** public origin used to build absolute links */
  origin: string;
  user: User | null;
  /** "http" or "mcp" — used for audit and rate-limit keys */
  via: 'http' | 'mcp' | 'cron' | 'script';
}

export function makeCtx(env: Env, opts: { origin: string; ip: string; user?: User | null; via?: Ctx['via']; now?: Date }): Ctx {
  const origin = (env.APP_URL ?? '').trim().replace(/\/+$/, '') || opts.origin;
  return { env, db: env.DB, now: opts.now ?? new Date(), ip: opts.ip, origin, user: opts.user ?? null, via: opts.via ?? 'http' };
}

export const nowIso = (ctx: Ctx) => ctx.now.toISOString();

// ---- outbox, audit, rate limits ----

export function emailStmt(ctx: Ctx, to: string, subject: string, body: string, kind: string): D1PreparedStatement {
  return stmt(
    ctx.db,
    'INSERT INTO outbox (id, to_email, subject, body, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    newId('eml'),
    to,
    subject,
    body,
    kind,
    nowIso(ctx),
  );
}

export async function queueEmail(ctx: Ctx, to: string, subject: string, body: string, kind: string): Promise<void> {
  await emailStmt(ctx, to, subject, body, kind).run();
}

export function auditStmt(ctx: Ctx, action: string, subjectType: string, subjectId: string, detail?: unknown): D1PreparedStatement {
  return stmt(
    ctx.db,
    'INSERT INTO audit_log (actor_id, actor_email, via, action, subject_type, subject_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.user?.id ?? null,
    ctx.user?.email ?? null,
    ctx.via,
    action,
    subjectType,
    subjectId,
    detail === undefined ? null : JSON.stringify(detail),
    nowIso(ctx),
  );
}

export async function audit(ctx: Ctx, action: string, subjectType: string, subjectId: string, detail?: unknown): Promise<void> {
  await auditStmt(ctx, action, subjectType, subjectId, detail).run();
}

/**
 * Fixed-window counter in D1. Throws 429 when `limit` is exceeded within `windowSec`.
 * One UPSERT statement, so concurrent hits count correctly.
 */
export async function rateLimit(ctx: Ctx, key: string, limit: number, windowSec: number): Promise<void> {
  const nowSec = Math.floor(ctx.now.getTime() / 1000);
  const windowStart = nowSec - (nowSec % windowSec);
  const row = await first<{ count: number }>(
    ctx.db,
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
       window_start = excluded.window_start
     RETURNING count`,
    key,
    windowStart,
  );
  if (row && row.count > limit) {
    throw new ApiError(429, 'rate_limited', 'Too many requests. Please wait a few minutes and try again.', {
      retry_after_seconds: windowStart + windowSec - nowSec,
    });
  }
}

export async function pruneRateLimits(ctx: Ctx): Promise<void> {
  await run(ctx.db, 'DELETE FROM rate_limits WHERE window_start < ?', Math.floor(ctx.now.getTime() / 1000) - 86400);
}
