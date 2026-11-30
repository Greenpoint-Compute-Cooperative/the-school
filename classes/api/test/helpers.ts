// Test harness: a real local D1 (Miniflare/workerd SQLite) with the migrations applied, and the Hono app called in-process.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { app } from '../src/app.ts';
import type { Env } from '../src/env.ts';
import { localToUtc, localDate } from '../src/time.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface Res {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

export interface Harness {
  db: D1Database;
  env: Env;
  call: (method: string, path: string, opts?: { body?: unknown; cookie?: string; headers?: Record<string, string>; ip?: string; raw?: string }) => Promise<Res>;
  signIn: (email: string) => Promise<string>;
  sql: (q: string, ...params: unknown[]) => Promise<any[]>;
  dispose: () => Promise<void>;
}

export async function setup(envOverrides: Partial<Env> = {}): Promise<Harness> {
  // persist: false — an ephemeral local D1 (workerd's SQLite) per test file, gone on dispose().
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: join(root, 'test', 'wrangler.test.jsonc'), persist: false, remoteBindings: false, envFiles: [] });
  const db = proxy.env.DB;
  const dir = join(root, 'migrations');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    const stmts = splitSql(readFileSync(join(dir, f), 'utf8'));
    await db.batch(stmts.map((s) => db.prepare(s)));
  }
  const env: Env = { DB: db, PAYMENTS_MODE: 'mock', DEV_MODE: '1', ADMIN_EMAILS: 'admin@test.example', APP_URL: 'http://localhost:8791', ...envOverrides };
  const execCtx = { waitUntil() {}, passThroughOnException() {}, props: {} };
  let ipCounter = 0;
  const call: Harness['call'] = async (method, path, opts = {}) => {
    const headers: Record<string, string> = { 'cf-connecting-ip': opts.ip ?? `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`, ...(opts.headers ?? {}) };
    if (opts.cookie) headers.cookie = opts.cookie;
    let bodyInit: string | undefined;
    if (opts.raw !== undefined) bodyInit = opts.raw;
    else if (opts.body !== undefined) {
      bodyInit = JSON.stringify(opts.body);
      headers['content-type'] ??= 'application/json';
    }
    const req = new Request(`http://localhost:8791${path}`, { method, headers, body: bodyInit, redirect: 'manual' });
    const res = await app.fetch(req, env, execCtx as never);
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  };
  const signIn = async (email: string) => {
    const r = await call('POST', '/api/auth/request-link', { body: { email } });
    if (r.status !== 200) throw new Error(`request-link failed: ${r.status} ${r.text}`);
    const token = new URL(r.json.dev_link).searchParams.get('token')!;
    const v = await call('GET', `/api/auth/verify?token=${encodeURIComponent(token)}`);
    const set = v.headers.get('set-cookie') ?? '';
    const m = /school_session=([^;]+)/.exec(set);
    if (!m) throw new Error(`verify did not set a cookie: ${v.status} ${set}`);
    return `school_session=${m[1]}`;
  };
  const sql = async (q: string, ...params: unknown[]) => {
    const s = db.prepare(q);
    const r = await (params.length ? s.bind(...params) : s).all();
    return r.results as any[];
  };
  return { db, env, call, signIn, sql, dispose: () => proxy.dispose() };
}

/** A New York local date N days from today, at HH:MM, as "YYYY-MM-DDTHH:MM". */
export function nyLocal(daysFromNow: number, time = '19:00'): string {
  const d = localDate(Date.now() + daysFromNow * 86400000);
  return `${d}T${time}`;
}

export function nyUtc(daysFromNow: number, time = '19:00'): string {
  const d = localDate(Date.now() + daysFromNow * 86400000);
  return new Date(localToUtc(d, time)).toISOString();
}

let seq = 0;
const uid = (p: string) => `${p}_t${++seq}_${Math.random().toString(36).slice(2, 8)}`;

/** Insert programs, users, stewards and instructors directly (fast fixtures). */
export async function baseFixtures(h: Harness) {
  const now = new Date().toISOString();
  const programs = {
    onl: { id: uid('prg'), slug: 'open-note-labs' },
    ai: { id: uid('prg'), slug: 'nyc-creative-ai-forum' },
    school: { id: uid('prg'), slug: 'the-school' },
  };
  for (const [k, p] of Object.entries(programs)) {
    await h.sql('INSERT INTO programs (id, slug, name, fee_bps, created_at, updated_at) VALUES (?, ?, ?, 3000, ?, ?)', p.id, p.slug, `Program ${k}`, now, now);
  }
  const mkUser = async (email: string, role: string) => {
    const id = uid('usr');
    await h.sql('INSERT INTO users (id, email, name, role, created_at) VALUES (?, ?, ?, ?, ?)', id, email, email.split('@')[0], role, now);
    return id;
  };
  const mkInstructor = async (email: string, slug: string, payouts = 1) => {
    const id = await mkUser(email, 'instructor');
    await h.sql(
      'INSERT INTO instructors (user_id, slug, display_name, bio, links, stripe_account_id, payouts_enabled, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, slug, `Teacher ${slug}`, 'bio', '[]', payouts ? `acct_test_${slug}` : null, payouts, 'active', now, now,
    );
    return id;
  };
  const users = {
    teacher: await mkInstructor('teacher@test.example', 'teacher'),
    teacher2: await mkInstructor('teacher2@test.example', 'teacher-two'),
    stewardOnl: await mkUser('steward.onl@test.example', 'member'),
    stewardAi: await mkUser('steward.ai@test.example', 'member'),
    member: await mkUser('member@test.example', 'member'),
  };
  await h.sql('INSERT INTO program_stewards (program_id, user_id) VALUES (?, ?)', programs.onl.id, users.stewardOnl);
  await h.sql('INSERT INTO program_stewards (program_id, user_id) VALUES (?, ?)', programs.ai.id, users.stewardAi);
  return { programs, users };
}

/** Insert a published class with explicit sessions (bypasses review; used where review isn't the subject). */
export async function publishedClass(
  h: Harness,
  o: { instructor: string; program: string; capacity?: number; price?: number; kind?: string; pricing?: string; room?: string | null; sessions: { start: string; end: string }[]; status?: string },
) {
  const id = uid('cls');
  const now = new Date().toISOString();
  await h.sql(
    `INSERT INTO classes (id, slug, instructor_id, program_id, title, kind, price_cents, pricing, capacity, room_id, status, schedule, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
    id, id.replace(/_/g, '-'), o.instructor, o.program, `Class ${id}`, o.kind ?? 'one_time', o.price ?? 2000, o.pricing ?? 'per_session', o.capacity ?? 10,
    o.room === undefined ? 'll-g1' : o.room, o.status ?? 'published', now, now,
  );
  const sessionIds: string[] = [];
  for (const s of o.sessions) {
    const sid = uid('ses');
    await h.sql('INSERT INTO sessions (id, class_id, starts_at, ends_at, room_id) VALUES (?, ?, ?, ?, ?)', sid, id, s.start, s.end, o.room === undefined ? 'll-g1' : o.room);
    sessionIds.push(sid);
  }
  return { id, slug: id.replace(/_/g, '-'), sessionIds };
}

export const hours = (iso: string, h: number) => new Date(Date.parse(iso) + h * 3600000).toISOString();
