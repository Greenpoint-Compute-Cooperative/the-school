// Seats, holds, confirmation, cancellation and refunds.
import { requireProgramManager } from '../auth.ts';
import { bookingPageUrl, checkoutPaid, expireCheckout, refundPayment, startCheckout } from '../checkout.ts';
import type { Ctx } from '../ctx.ts';
import { audit, nowIso, queueEmail, rateLimit } from '../ctx.ts';
import { all, first, run, stmt } from '../db.ts';
import { HOLD_MINUTES, paymentsMode } from '../env.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { localLabel } from '../time.ts';
import { feeFor, newId, priceLabel, randomToken, sha256Hex } from '../util.ts';
import type { Obj } from '../validate.ts';
import { asObject, optInt, optStr, reqEmail, reqStr } from '../validate.ts';
import type { ClassRow, SessionRow } from './shared.ts';
import { capSql, CLASS_SELECT, loadClass, roomsById, sessionOut, sessionsFor, takenSql } from './shared.ts';

export interface BookingRow {
  id: string;
  class_id: string;
  session_id: string | null;
  scope: 'session' | 'series';
  email: string;
  name: string;
  quantity: number;
  amount_cents: number;
  fee_cents: number;
  fee_bps: number;
  refunded_cents: number;
  status: 'pending' | 'confirmed' | 'cancelled' | 'refunded' | 'expired';
  payment_mode: 'free' | 'mock' | 'stripe';
  stripe_checkout_id: string | null;
  stripe_payment_intent: string | null;
  checkout_url: string | null;
  hold_expires_at: string | null;
  token_hash: string;
  note: string | null;
  is_sample: number;
  created_at: string;
  confirmed_at: string | null;
  cancelled_at: string | null;
  refunded_at: string | null;
}

/** Release holds whose 30 minutes are up. Seat counts already ignore them; this just makes the status honest. */
export async function sweepExpired(ctx: Ctx): Promise<number> {
  return run(ctx.db, "UPDATE bookings SET status = 'expired' WHERE status = 'pending' AND hold_expires_at <= ?", nowIso(ctx));
}

const INSERT_COLS = '(id, class_id, session_id, scope, email, name, quantity, amount_cents, fee_cents, fee_bps, status, payment_mode, hold_expires_at, token_hash, created_at, confirmed_at)';

// One statement each: the seat check and the insert happen atomically, so concurrent requests cannot oversell.
const INSERT_SESSION_BOOKING = `INSERT INTO bookings ${INSERT_COLS}
  SELECT ?1, s.class_id, s.id, 'session', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14
  FROM sessions s JOIN classes c ON c.id = s.class_id
  WHERE s.id = ?2 AND s.status = 'scheduled' AND c.status = 'published' AND s.starts_at > ?13
    AND ${takenSql('s', '?13')} + ?5 <= ${capSql('s', 'c')}`;

const INSERT_SERIES_BOOKING = `INSERT INTO bookings ${INSERT_COLS}
  SELECT ?1, c.id, NULL, 'series', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14
  FROM classes c
  WHERE c.id = ?2 AND c.status = 'published'
    AND EXISTS (SELECT 1 FROM sessions s WHERE s.class_id = c.id AND s.status = 'scheduled' AND s.starts_at > ?13)
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.class_id = c.id AND s.status = 'scheduled' AND s.starts_at > ?13
                    AND ${takenSql('s', '?13')} + ?5 > ${capSql('s', 'c')})`;

/** Confirm a pending booking; if its hold has lapsed (or it was expired), only if the seats are still free. */
const CONFIRM_BOOKING = `UPDATE bookings SET status = 'confirmed', confirmed_at = ?2, hold_expires_at = NULL,
    stripe_payment_intent = COALESCE(?3, stripe_payment_intent)
  WHERE id = ?1 AND status IN ('pending', 'expired')
    AND EXISTS (SELECT 1 FROM classes c WHERE c.id = bookings.class_id AND c.status = 'published')
    AND (
      (status = 'pending' AND hold_expires_at > ?2)
      OR (scope = 'session' AND EXISTS (
            SELECT 1 FROM sessions s JOIN classes c ON c.id = s.class_id
            WHERE s.id = bookings.session_id AND s.status = 'scheduled'
              AND ${takenSql('s', '?2', 'bookings.id')} + bookings.quantity <= ${capSql('s', 'c')}))
      OR (scope = 'series' AND NOT EXISTS (
            SELECT 1 FROM sessions s JOIN classes c ON c.id = s.class_id
            WHERE s.class_id = bookings.class_id AND s.status = 'scheduled' AND s.starts_at > ?2
              AND ${takenSql('s', '?2', 'bookings.id')} + bookings.quantity > ${capSql('s', 'c')}))
    )`;

async function instructorPayout(ctx: Ctx, userId: string) {
  return first<{ stripe_account_id: string | null; payouts_enabled: number }>(ctx.db, 'SELECT stripe_account_id, payouts_enabled FROM instructors WHERE user_id = ?', userId);
}

/** POST /api/bookings and the MCP book_class tool. */
export async function createBooking(ctx: Ctx, input: unknown) {
  const o = asObject(input);
  const name = reqStr(o, 'name', { min: 1, max: 120 });
  const email = reqEmail(o);
  const quantity = optInt(o, 'quantity', 1, 10) ?? 1;
  const sessionId = optStr(o, 'session_id', { max: 64 });
  const classRef = optStr(o, 'class_id', { max: 120 }) ?? optStr(o, 'class_slug', { max: 120 });
  if (!sessionId && !classRef) throw badRequest('missing_field', 'Give session_id (one session) or class_id (a whole series).');
  await rateLimit(ctx, `book:ip:${ctx.ip}`, 30, 600);
  await rateLimit(ctx, `book:email:${email}`, 15, 600);
  await sweepExpired(ctx);

  let cls: ClassRow;
  let scope: 'session' | 'series';
  let target: string;
  if (sessionId) {
    const s = await first<{ class_id: string }>(ctx.db, 'SELECT class_id FROM sessions WHERE id = ?', sessionId);
    if (!s) throw notFound('No such session.');
    cls = await loadClass(ctx, s.class_id);
    if (cls.pricing === 'whole_series') throw conflict('series_only', 'This class is sold as a whole series. Book it with class_id instead of session_id.');
    scope = 'session';
    target = sessionId;
  } else {
    const row = await first<ClassRow>(ctx.db, `${CLASS_SELECT} WHERE c.id = ?1 OR c.slug = ?1`, classRef);
    if (!row) throw notFound('No such class.');
    cls = row;
    if (cls.kind === 'recurring') throw badRequest('session_required', 'Weekly classes are booked one session at a time: give session_id.');
    scope = cls.kind === 'one_time' ? 'session' : 'series';
    target = cls.id;
  }
  if (cls.status !== 'published') throw conflict('not_bookable', 'This class is not open for booking.');

  const upcoming = (await sessionsFor(ctx, [cls.id])).get(cls.id) ?? [];
  if (upcoming.length === 0) throw conflict('no_upcoming_sessions', 'This class has no upcoming sessions.');
  let session: SessionRow | undefined;
  if (scope === 'session') {
    session = sessionId ? upcoming.find((s) => s.id === sessionId) : upcoming[0];
    if (!session) throw conflict('session_unavailable', 'That session has already started or was cancelled.');
    target = session.id;
  }

  const unit = scope === 'session' || cls.pricing === 'whole_series' ? cls.price_cents : cls.price_cents * upcoming.length;
  const amount = unit * quantity;
  const feeBps = cls.program_fee_bps;
  const fee = feeFor(amount, feeBps);
  const free = amount === 0;
  const mode = free ? 'free' : paymentsMode(ctx.env);

  let payout: { stripe_account_id: string | null; payouts_enabled: number } | null = null;
  if (mode === 'stripe') {
    payout = await instructorPayout(ctx, cls.instructor_id);
    if (!payout?.stripe_account_id || !payout.payouts_enabled) throw conflict('payments_unavailable', "This instructor hasn't finished setting up payouts, so this class can't take payments yet.");
  }

  const id = newId('bkg');
  const token = randomToken(24);
  const now = nowIso(ctx);
  const holdUntil = new Date(ctx.now.getTime() + HOLD_MINUTES * 60000);
  const status = free ? 'confirmed' : 'pending';
  const changes = (
    await stmt(
      ctx.db,
      scope === 'session' ? INSERT_SESSION_BOOKING : INSERT_SERIES_BOOKING,
      id,
      target,
      email,
      name,
      quantity,
      amount,
      fee,
      feeBps,
      status,
      mode,
      free ? null : holdUntil.toISOString(),
      await sha256Hex(token),
      now,
      free ? now : null,
    ).run()
  ).meta.changes;

  if (changes !== 1) {
    const fresh = (await sessionsFor(ctx, [cls.id])).get(cls.id) ?? [];
    const relevant = scope === 'session' ? fresh.filter((s) => s.id === target) : fresh;
    const left = relevant.length ? Math.min(...relevant.map((s) => Math.max(0, s.cap - s.taken))) : 0;
    throw conflict('sold_out', left === 0 ? 'Sorry, this is sold out.' : `Only ${left} seat${left === 1 ? '' : 's'} left.`, { seats_left: left });
  }

  const when = session ? localLabel(Date.parse(session.starts_at), Date.parse(session.ends_at)) : `${upcoming.length} sessions from ${localLabel(Date.parse(upcoming[0].starts_at))}`;
  let checkoutUrl: string | undefined;
  if (!free) {
    try {
      const co = await startCheckout(ctx, {
        bookingId: id,
        token,
        title: cls.title,
        when,
        unitAmountCents: unit,
        quantity,
        feeCents: fee,
        email,
        destinationAccount: payout?.stripe_account_id ?? null,
        holdExpiresAt: holdUntil,
      });
      checkoutUrl = co.url;
      await run(ctx.db, 'UPDATE bookings SET checkout_url = ?, stripe_checkout_id = ? WHERE id = ?', co.url, co.checkoutId, id);
    } catch (e) {
      await run(ctx.db, "UPDATE bookings SET status = 'cancelled', cancelled_at = ?, note = 'checkout could not start' WHERE id = ?", now, id);
      throw e;
    }
  } else {
    await sendConfirmation(ctx, id, token);
  }
  await audit(ctx, 'booking.create', 'booking', id, { class_id: cls.id, scope, quantity, amount, status });
  return {
    booking_id: id,
    status,
    token,
    status_url: bookingPageUrl(ctx, id, token),
    ...(checkoutUrl ? { checkout_url: checkoutUrl, hold_expires_at: holdUntil.toISOString() } : {}),
    amount_cents: amount,
    amount_label: priceLabel(amount),
    quantity,
    scope,
  };
}

async function loadBooking(ctx: Ctx, id: string): Promise<BookingRow> {
  const b = await first<BookingRow>(ctx.db, 'SELECT * FROM bookings WHERE id = ?', id);
  if (!b) throw notFound('No such booking.');
  return b;
}

async function checkToken(b: BookingRow, token: unknown): Promise<void> {
  if (typeof token !== 'string' || token.length > 200 || (await sha256Hex(token)) !== b.token_hash) throw forbidden('This booking link is not valid.');
}

/** The booking with its class and sessions, for the buyer's status page and emails. */
export async function bookingView(ctx: Ctx, b: BookingRow) {
  const cls = await loadClass(ctx, b.class_id);
  const rooms = await roomsById(ctx);
  let sessions: SessionRow[];
  if (b.scope === 'session') {
    const m = await sessionsFor(ctx, [b.class_id], { upcomingOnly: false, includeCancelled: true });
    sessions = (m.get(b.class_id) ?? []).filter((s) => s.id === b.session_id);
  } else {
    sessions = (await sessionsFor(ctx, [b.class_id], { upcomingOnly: false, includeCancelled: true })).get(b.class_id) ?? [];
  }
  const holdLive = b.status === 'pending' && b.hold_expires_at && b.hold_expires_at > nowIso(ctx);
  return {
    id: b.id,
    status: b.status === 'pending' && !holdLive ? 'expired' : b.status,
    scope: b.scope,
    name: b.name,
    email: b.email,
    quantity: b.quantity,
    amount_cents: b.amount_cents,
    amount_label: priceLabel(b.amount_cents),
    refunded_cents: b.refunded_cents,
    currency: 'usd',
    payment_mode: b.payment_mode,
    hold_expires_at: holdLive ? b.hold_expires_at : null,
    checkout_url: holdLive ? b.checkout_url : null,
    created_at: b.created_at,
    confirmed_at: b.confirmed_at,
    note: b.note,
    is_sample: !!b.is_sample,
    class: {
      id: cls.id,
      slug: cls.slug,
      title: cls.title,
      kind: cls.kind,
      program: { slug: cls.program_slug, name: cls.program_name },
      instructor: { slug: cls.instructor_slug, display_name: cls.instructor_name },
    },
    sessions: sessions.map((s) => sessionOut(s, rooms)),
    address: 'The School, 29 Nassau Ave, Brooklyn, NY 11222',
  };
}

/** GET /api/bookings/:id?token= */
export async function getBooking(ctx: Ctx, id: string, token: unknown) {
  let b = await loadBooking(ctx, id);
  await checkToken(b, token);
  if (b.status === 'pending' && b.stripe_checkout_id) {
    const paid = await checkoutPaid(ctx, b.stripe_checkout_id);
    if (paid?.paid) {
      await confirmBooking(ctx, id, { paymentIntent: paid.paymentIntent });
      b = await loadBooking(ctx, id);
    }
  }
  if (b.status === 'pending' && b.hold_expires_at && b.hold_expires_at <= nowIso(ctx)) {
    await run(ctx.db, "UPDATE bookings SET status = 'expired' WHERE id = ? AND status = 'pending'", id);
    b.status = 'expired';
  }
  return bookingView(ctx, b);
}

async function sendConfirmation(ctx: Ctx, bookingId: string, token?: string) {
  const b = await loadBooking(ctx, bookingId);
  const v = await bookingView(ctx, b);
  const lines = v.sessions.map((s) => `  • ${s.local}${s.room ? ` — ${s.room.name} (${s.room.floor_name}, ${s.room.floor_label})` : ''}`);
  const link = token ? `\nYour booking: ${bookingPageUrl(ctx, b.id, token)}\n` : '';
  await queueEmail(
    ctx,
    b.email,
    `You're booked: ${v.class.title}`,
    `Hi ${b.name},\n\nYou're booked for ${v.class.title} with ${v.class.instructor.display_name} (${b.quantity} seat${b.quantity === 1 ? '' : 's'}, ${v.amount_label}).\n\n${lines.join('\n')}\n\nThe School, 29 Nassau Ave, Brooklyn, NY 11222.\n${link}\nSee you there.`,
    'booking_confirmed',
  );
}

export type ConfirmResult = { confirmed: true; already?: boolean } | { confirmed: false; status: string; reason: string };

/** The one confirm path, used by the Stripe webhook and the mock checkout's Pay button. */
export async function confirmBooking(ctx: Ctx, id: string, opts: { paymentIntent?: string | null; token?: string } = {}): Promise<ConfirmResult> {
  const changes = (await stmt(ctx.db, CONFIRM_BOOKING, id, nowIso(ctx), opts.paymentIntent ?? null).run()).meta.changes;
  if (changes === 1) {
    await audit(ctx, 'booking.confirm', 'booking', id, { payment_intent: opts.paymentIntent ?? null });
    await sendConfirmation(ctx, id, opts.token);
    return { confirmed: true };
  }
  const b = await loadBooking(ctx, id);
  if (b.status === 'confirmed') return { confirmed: true, already: true };
  const cls = await first<{ status: string }>(ctx.db, 'SELECT status FROM classes WHERE id = ?', b.class_id);
  if (cls?.status !== 'published') return { confirmed: false, status: b.status, reason: 'class_not_available' };
  if (b.status === 'pending' || b.status === 'expired') return { confirmed: false, status: b.status, reason: 'hold_expired_sold_out' };
  return { confirmed: false, status: b.status, reason: `booking_${b.status}` };
}

/** The one expire path, used by checkout.session.expired and the mock checkout's Cancel button. */
export async function expireBooking(ctx: Ctx, id: string): Promise<boolean> {
  const n = await run(ctx.db, "UPDATE bookings SET status = 'expired' WHERE id = ? AND status = 'pending'", id);
  if (n) await audit(ctx, 'booking.expire', 'booking', id);
  return n === 1;
}

/** POST /api/bookings/:id/cancel?token= — the buyer lets go of a pending hold early. */
export async function cancelPendingBooking(ctx: Ctx, id: string, token: unknown) {
  const b = await loadBooking(ctx, id);
  await checkToken(b, token);
  if (b.status !== 'pending') throw conflict('not_pending', `This booking is ${b.status}; only a pending hold can be released here.`);
  await run(ctx.db, "UPDATE bookings SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'pending'", nowIso(ctx), id);
  await expireCheckout(ctx, b.stripe_checkout_id);
  await audit(ctx, 'booking.release', 'booking', id);
  return getBooking(ctx, id, token);
}

/** Refund (all or part of) a confirmed booking. Permission is checked by the caller. */
export async function refundInternal(ctx: Ctx, b: BookingRow, amountCents: number | undefined, reason: string) {
  if (b.status !== 'confirmed') throw conflict('not_refundable', `This booking is ${b.status}.`);
  const remaining = b.amount_cents - b.refunded_cents;
  if (b.amount_cents === 0 || b.payment_mode === 'free') {
    await run(ctx.db, "UPDATE bookings SET status = 'cancelled', cancelled_at = ?, note = ? WHERE id = ?", nowIso(ctx), reason, b.id);
    return { refunded_cents: 0, status: 'cancelled' };
  }
  const amount = amountCents ?? remaining;
  if (amount < 1 || amount > remaining) throw badRequest('invalid_amount', `amount_cents must be between 1 and ${remaining}.`);
  const refundId = await refundPayment(ctx, b, amount === b.amount_cents ? undefined : amount);
  const total = b.refunded_cents + amount;
  const full = total >= b.amount_cents;
  await run(
    ctx.db,
    `UPDATE bookings SET refunded_cents = ?, status = ?, refunded_at = ?, note = ? WHERE id = ?`,
    total,
    full ? 'refunded' : 'confirmed',
    nowIso(ctx),
    reason,
    b.id,
  );
  await audit(ctx, 'booking.refund', 'booking', b.id, { amount, refund_id: refundId, reason });
  return { refunded_cents: total, status: full ? 'refunded' : 'confirmed', refund_id: refundId };
}

/** POST /api/admin/bookings/:id/refund {amount_cents?, note?} */
export async function adminRefund(ctx: Ctx, id: string, input: Obj) {
  const b = await loadBooking(ctx, id);
  const cls = await loadClass(ctx, b.class_id);
  await requireProgramManager(ctx, cls.program_id);
  const amount = optInt(input, 'amount_cents', 1, 10_000_000);
  const note = optStr(input, 'note', { max: 500 }) ?? 'Refunded by The School';
  const r = await refundInternal(ctx, b, amount, note);
  await queueEmail(
    ctx,
    b.email,
    `Refund for ${cls.title}`,
    `Hi ${b.name},\n\nWe've refunded ${priceLabel(r.refunded_cents - b.refunded_cents)} for ${cls.title}.${note ? `\n\nNote: ${note}` : ''}\n\nThe School`,
    'booking_refunded',
  );
  return { booking_id: id, ...r };
}

/** After money arrived for a booking we could not honour (hold lapsed and the class filled up): give it back. */
export async function refundUnplaceable(ctx: Ctx, id: string, paymentIntent: string | null) {
  const b = await loadBooking(ctx, id);
  if (paymentIntent) await run(ctx.db, 'UPDATE bookings SET stripe_payment_intent = ? WHERE id = ?', paymentIntent, id);
  const fresh = { ...b, stripe_payment_intent: paymentIntent ?? b.stripe_payment_intent };
  try {
    await refundPayment(ctx, fresh);
    await run(ctx.db, "UPDATE bookings SET status = 'refunded', refunded_cents = amount_cents, refunded_at = ?, note = 'Paid after the hold expired and the class was full; refunded automatically' WHERE id = ?", nowIso(ctx), id);
    await queueEmail(ctx, b.email, 'Your class was full: refunded', `Hi ${b.name},\n\nYour payment came through after your 30-minute hold ran out, and the last seats had gone. We've refunded you in full.\n\nThe School`, 'booking_autorefund');
  } catch (e) {
    await run(ctx.db, "UPDATE bookings SET note = 'Paid after hold expired and class full; AUTOMATIC REFUND FAILED — refund by hand' WHERE id = ?", id);
    await audit(ctx, 'booking.autorefund_failed', 'booking', id, { error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

/** GET /api/admin/bookings?class_id=&status= */
export async function adminListBookings(ctx: Ctx, programIds: string[] | null, q: { class_id?: unknown; status?: unknown; limit?: unknown }) {
  const params: unknown[] = [];
  const where: string[] = [];
  if (programIds) {
    params.push(JSON.stringify(programIds));
    where.push(`c.program_id IN (SELECT value FROM json_each(?${params.length}))`);
  }
  if (q.class_id) {
    params.push(String(q.class_id));
    where.push(`(c.id = ?${params.length} OR c.slug = ?${params.length})`);
  }
  if (q.status) {
    params.push(String(q.status));
    where.push(`b.status = ?${params.length}`);
  }
  const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 1000);
  const rows = await all(
    ctx.db,
    `SELECT b.id, b.class_id, b.session_id, b.scope, b.name, b.email, b.quantity, b.amount_cents, b.fee_cents, b.fee_bps, b.refunded_cents,
       b.status, b.payment_mode, b.created_at, b.confirmed_at, b.note, b.is_sample, c.slug AS class_slug, c.title AS class_title, s.starts_at
     FROM bookings b JOIN classes c ON c.id = b.class_id LEFT JOIN sessions s ON s.id = b.session_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY b.created_at DESC LIMIT ${limit}`,
    ...params,
  );
  return rows.map((r) => ({ ...r, is_sample: !!r.is_sample, session_local: r.starts_at ? localLabel(Date.parse(r.starts_at)) : null }));
}
