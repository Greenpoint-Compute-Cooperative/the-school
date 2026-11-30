// Admin and steward tools: money summary, rooms, programs.
import { requireAdmin, requireManager, requireProgramManager, upsertUser } from '../auth.ts';
import type { Ctx } from '../ctx.ts';
import { audit, nowIso } from '../ctx.ts';
import { all, first, run, stmt } from '../db.ts';
import { paymentsMode } from '../env.ts';
import { badRequest, notFound } from '../errors.ts';
import { newId, parseJson, slugify } from '../util.ts';
import { asObject, normEmail, optInt, optStr, optUrl, reqStr } from '../validate.ts';
import type { RoomRow } from './shared.ts';
import { findProgram, roomOut } from './shared.ts';

/** GET /api/admin/summary — gross, fees and what instructors are owed, by program (net of refunds). */
export async function summary(ctx: Ctx) {
  const { programIds } = await requireManager(ctx);
  const rows = await all(
    ctx.db,
    `SELECT p.id AS program_id, p.slug, p.name, p.fee_bps, c.instructor_id, i.display_name, i.slug AS instructor_slug,
       b.amount_cents, b.fee_cents, b.refunded_cents, b.quantity, b.payment_mode
     FROM bookings b JOIN classes c ON c.id = b.class_id JOIN programs p ON p.id = c.program_id JOIN instructors i ON i.user_id = c.instructor_id
     WHERE b.status IN ('confirmed', 'refunded')`,
  );
  const programs = await all(ctx.db, 'SELECT id, slug, name, fee_bps FROM programs ORDER BY name');
  const scope = programIds ? new Set(programIds) : null;
  type Acc = { bookings: number; seats: number; gross_cents: number; refunded_cents: number; fee_cents: number; instructor_share_cents: number };
  const zero = (): Acc => ({ bookings: 0, seats: 0, gross_cents: 0, refunded_cents: 0, fee_cents: 0, instructor_share_cents: 0 });
  const byProgram = new Map<string, Acc & { instructors: Map<string, Acc & { slug: string; display_name: string }> }>();
  for (const p of programs) if (!scope || scope.has(p.id)) byProgram.set(p.id, { ...zero(), instructors: new Map() });
  for (const r of rows) {
    const acc = byProgram.get(r.program_id);
    if (!acc) continue;
    const net = r.amount_cents - r.refunded_cents;
    // the platform fee is refunded in proportion to the refund
    const fee = r.amount_cents > 0 ? r.fee_cents - Math.round((r.fee_cents * r.refunded_cents) / r.amount_cents) : 0;
    const add = (a: Acc) => {
      a.bookings += 1;
      a.seats += r.quantity;
      a.gross_cents += r.amount_cents;
      a.refunded_cents += r.refunded_cents;
      a.fee_cents += fee;
      a.instructor_share_cents += net - fee;
    };
    add(acc);
    const ins = acc.instructors.get(r.instructor_id) ?? { ...zero(), slug: r.instructor_slug, display_name: r.display_name };
    add(ins);
    acc.instructors.set(r.instructor_id, ins);
  }
  const out = programs
    .filter((p) => byProgram.has(p.id))
    .map((p) => {
      const a = byProgram.get(p.id)!;
      const { instructors, ...totals } = a;
      return { program: { id: p.id, slug: p.slug, name: p.name, fee_bps: p.fee_bps }, ...totals, net_cents: totals.gross_cents - totals.refunded_cents, by_instructor: [...instructors.values()] };
    });
  const total = out.reduce((t, p) => ({ gross_cents: t.gross_cents + p.gross_cents, refunded_cents: t.refunded_cents + p.refunded_cents, fee_cents: t.fee_cents + p.fee_cents, instructor_share_cents: t.instructor_share_cents + p.instructor_share_cents }), {
    gross_cents: 0,
    refunded_cents: 0,
    fee_cents: 0,
    instructor_share_cents: 0,
  });
  return {
    payments_mode: paymentsMode(ctx.env),
    note:
      paymentsMode(ctx.env) === 'stripe'
        ? 'Stripe destination charges pay instructors automatically; instructor_share_cents is what was transferred to them.'
        : 'Mock payments: no money moved. instructor_share_cents is what would be owed to instructors.',
    totals: total,
    programs: out,
  };
}

/** PUT /api/admin/rooms/:id {capacity, bookable?} — admins only. */
export async function updateRoom(ctx: Ctx, id: string, input: unknown) {
  requireAdmin(ctx);
  const o = asObject(input);
  const room = await first<RoomRow>(ctx.db, 'SELECT * FROM rooms WHERE id = ?', id);
  if (!room) throw notFound('No such room.');
  const capacity = o.capacity === null ? null : optInt(o, 'capacity', 1, 2000);
  if (capacity === undefined && o.bookable === undefined) throw badRequest('missing_field', 'Give capacity (a number, or null for unknown) and/or bookable.');
  const bookable = o.bookable === undefined ? room.bookable : o.bookable ? 1 : 0;
  await run(ctx.db, 'UPDATE rooms SET capacity = ?, bookable = ? WHERE id = ?', capacity === undefined ? room.capacity : capacity, bookable, id);
  await audit(ctx, 'room.update', 'room', id, { capacity, bookable });
  return roomOut((await first<RoomRow>(ctx.db, 'SELECT * FROM rooms WHERE id = ?', id))!);
}

async function programOut(ctx: Ctx, id: string) {
  const p = await first(ctx.db, 'SELECT * FROM programs WHERE id = ?', id);
  if (!p) throw notFound('No such program.');
  const stewards = await all(ctx.db, 'SELECT u.id, u.email, u.name FROM program_stewards ps JOIN users u ON u.id = ps.user_id WHERE ps.program_id = ? ORDER BY u.email', id);
  return { id: p.id, slug: p.slug, name: p.name, blurb: p.blurb, led_by: p.led_by, covers: parseJson<string[]>(p.covers, []), fee_bps: p.fee_bps, luma_url: p.luma_url, is_sample: !!p.is_sample, stewards };
}

/**
 * PUT /api/admin/programs/:id {name?, blurb?, luma_url?, fee_bps?, steward_emails?}
 * Stewards may edit their program's name, blurb and Luma link; fee and stewards are admin-only.
 */
export async function updateProgram(ctx: Ctx, idOrSlug: string, input: unknown) {
  const o = asObject(input);
  const p = await findProgram(ctx, idOrSlug);
  if (!p) throw notFound('No such program.');
  await requireProgramManager(ctx, p.id);
  const adminOnly = ['fee_bps', 'steward_emails'].filter((k) => o[k] !== undefined);
  if (adminOnly.length) requireAdmin(ctx);
  const name = optStr(o, 'name', { min: 2, max: 120 });
  const blurb = o.blurb === '' ? '' : optStr(o, 'blurb', { max: 2000 });
  const luma = optUrl(o, 'luma_url');
  const fee = optInt(o, 'fee_bps', 0, 10000);
  const ledBy = o.led_by === '' ? '' : optStr(o, 'led_by', { max: 200 });
  let covers: string | undefined;
  if (o.covers !== undefined) {
    if (!Array.isArray(o.covers) || o.covers.length > 12 || o.covers.some((x) => typeof x !== 'string' || x.length > 80)) {
      throw badRequest('invalid_field', 'covers must be a list of up to 12 short topics.');
    }
    covers = JSON.stringify(o.covers.map((x) => (x as string).trim()).filter(Boolean));
  }
  if (ledBy !== undefined || covers !== undefined) {
    await run(ctx.db, 'UPDATE programs SET led_by = COALESCE(?, led_by), covers = COALESCE(?, covers) WHERE id = ?', ledBy ?? null, covers ?? null, p.id);
  }
  await run(
    ctx.db,
    `UPDATE programs SET name = COALESCE(?, name), blurb = COALESCE(?, blurb), luma_url = CASE WHEN ? = 1 THEN ? ELSE luma_url END,
       fee_bps = COALESCE(?, fee_bps), updated_at = ? WHERE id = ?`,
    name ?? null,
    blurb ?? null,
    luma !== undefined ? 1 : 0,
    luma ?? null,
    fee ?? null,
    nowIso(ctx),
    p.id,
  );
  if (o.steward_emails !== undefined) {
    if (!Array.isArray(o.steward_emails) || o.steward_emails.length > 50) throw badRequest('invalid_field', 'steward_emails must be a list of emails.');
    const emails = o.steward_emails.map((e, i) => normEmail(e, `steward_emails[${i}]`));
    const users = [];
    for (const e of emails) users.push(await upsertUser(ctx, e, null));
    await ctx.db.batch([
      stmt(ctx.db, 'DELETE FROM program_stewards WHERE program_id = ?', p.id),
      ...users.map((u) => stmt(ctx.db, 'INSERT OR IGNORE INTO program_stewards (program_id, user_id) VALUES (?, ?)', p.id, u.id)),
    ]);
  }
  await audit(ctx, 'program.update', 'program', p.id, { name, blurb: blurb !== undefined, luma_url: luma, fee_bps: fee, steward_emails: o.steward_emails });
  return programOut(ctx, p.id);
}

/** POST /api/admin/programs {name, slug?, blurb?, fee_bps?, luma_url?} — admins only (not in the original contract). */
export async function createProgram(ctx: Ctx, input: unknown) {
  requireAdmin(ctx);
  const o = asObject(input);
  const name = reqStr(o, 'name', { min: 2, max: 120 });
  const slug = slugify(optStr(o, 'slug', { max: 60 }) ?? name);
  if (await findProgram(ctx, slug)) throw badRequest('duplicate_slug', `A program with slug "${slug}" exists.`);
  const id = newId('prg');
  const now = nowIso(ctx);
  await run(
    ctx.db,
    'INSERT INTO programs (id, slug, name, blurb, fee_bps, luma_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    slug,
    name,
    optStr(o, 'blurb', { max: 2000 }) ?? '',
    optInt(o, 'fee_bps', 0, 10000) ?? 3000,
    optUrl(o, 'luma_url') ?? null,
    now,
    now,
  );
  await audit(ctx, 'program.create', 'program', id);
  return programOut(ctx, id);
}

/** GET /api/admin/programs — with stewards. */
export async function adminPrograms(ctx: Ctx) {
  const { programIds } = await requireManager(ctx);
  const rows = await all<{ id: string }>(ctx.db, 'SELECT id FROM programs ORDER BY name');
  return Promise.all(rows.filter((r) => !programIds || programIds.includes(r.id)).map((r) => programOut(ctx, r.id)));
}
