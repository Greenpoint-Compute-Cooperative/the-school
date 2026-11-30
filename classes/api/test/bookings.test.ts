import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { feeFor } from '../src/util.ts';
import type { Harness } from './helpers.ts';
import { baseFixtures, hours, nyUtc, publishedClass, setup } from './helpers.ts';

let h: Harness;
let fx: Awaited<ReturnType<typeof baseFixtures>>;

before(async () => {
  h = await setup();
  fx = await baseFixtures(h);
});
after(() => h.dispose());

const one = (day: number) => {
  const start = nyUtc(day, '19:00');
  return [{ start, end: hours(start, 2) }];
};

describe('seats and holds', () => {
  it('never oversells under 25 concurrent booking requests', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, capacity: 5, sessions: one(10) });
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: `Buyer ${i}`, email: `buyer${i}@test.example`, quantity: 1 } })),
    );
    const ok = results.filter((r) => r.status === 201);
    const soldOut = results.filter((r) => r.status === 409 && r.json?.error?.code === 'sold_out');
    assert.equal(ok.length, 5, `expected 5 successes, got ${results.map((r) => r.status).join(',')}`);
    assert.equal(soldOut.length, 20);
    const held = await h.sql("SELECT COALESCE(SUM(quantity),0) AS n FROM bookings WHERE session_id = ? AND status = 'pending'", c.sessionIds[0]);
    assert.equal(held[0].n, 5);
    const detail = await h.call('GET', `/api/classes/${c.slug}`);
    assert.equal(detail.json.sessions[0].seats_left, 0);
    assert.equal(detail.json.sold_out, true);
  });

  it('never oversells with mixed quantities and whole-series bookings racing', async () => {
    const start1 = nyUtc(12, '18:00');
    const start2 = nyUtc(19, '18:00');
    const c = await publishedClass(h, {
      instructor: fx.users.teacher,
      program: fx.programs.school.id,
      kind: 'series',
      pricing: 'per_session',
      capacity: 7,
      sessions: [
        { start: start1, end: hours(start1, 1) },
        { start: start2, end: hours(start2, 1) },
      ],
    });
    const reqs = Array.from({ length: 16 }, (_, i) =>
      h.call('POST', '/api/bookings', {
        body: i % 2 === 0 ? { class_id: c.id, name: `S${i}`, email: `s${i}@test.example`, quantity: 2 } : { session_id: c.sessionIds[0], name: `D${i}`, email: `d${i}@test.example`, quantity: 1 },
      }),
    );
    await Promise.all(reqs);
    for (const sid of c.sessionIds) {
      const taken = await h.sql(
        `SELECT COALESCE(SUM(quantity),0) AS n FROM bookings WHERE (session_id = ?1 OR (scope = 'series' AND class_id = ?2)) AND status IN ('pending','confirmed')`,
        sid,
        c.id,
      );
      assert.ok(taken[0].n <= 7, `session ${sid} has ${taken[0].n} seats taken for capacity 7`);
    }
  });

  it('releases seats when a hold expires, and a lapsed hold cannot confirm into a full class', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, capacity: 1, sessions: one(11) });
    const first = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'First', email: 'first@test.example' } });
    assert.equal(first.status, 201);
    assert.equal(first.json.status, 'pending');
    assert.ok(first.json.hold_expires_at);
    const blocked = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Second', email: 'second@test.example' } });
    assert.equal(blocked.status, 409);
    // 31 minutes pass
    await h.sql('UPDATE bookings SET hold_expires_at = ? WHERE id = ?', new Date(Date.now() - 60000).toISOString(), first.json.booking_id);
    const second = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Second', email: 'second@test.example' } });
    assert.equal(second.status, 201, second.text);
    const expired = await h.sql('SELECT status FROM bookings WHERE id = ?', first.json.booking_id);
    assert.equal(expired[0].status, 'expired');
    // the first buyer now "pays" late: no seat left, so it must not confirm
    const late = await h.call('POST', `/api/mock-checkout/${first.json.booking_id}/pay`, { body: { token: first.json.token }, headers: { accept: 'application/json' } });
    assert.equal(late.status, 200);
    assert.equal(late.json.result.confirmed, false);
    const status = await h.call('GET', `/api/bookings/${first.json.booking_id}?token=${first.json.token}`);
    assert.equal(status.json.status, 'expired');
  });

  it('a lapsed hold can still confirm if seats are free', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, capacity: 3, sessions: one(13) });
    const b = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Slow', email: 'slow@test.example' } });
    await h.sql('UPDATE bookings SET hold_expires_at = ? WHERE id = ?', new Date(Date.now() - 60000).toISOString(), b.json.booking_id);
    const pay = await h.call('POST', `/api/mock-checkout/${b.json.booking_id}/pay`, { body: { token: b.json.token }, headers: { accept: 'application/json' } });
    assert.equal(pay.json.result.confirmed, true);
  });
});

describe('mock checkout', () => {
  it('Pay confirms the booking and queues an email; Cancel expires it and frees the seat', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, capacity: 2, price: 2500, sessions: one(14) });
    const a = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Payer', email: 'payer@test.example', quantity: 1 } });
    assert.equal(a.status, 201);
    assert.match(a.json.checkout_url, /\/api\/mock-checkout\/bkg_/);
    const page = await h.call('GET', new URL(a.json.checkout_url).pathname + new URL(a.json.checkout_url).search);
    assert.equal(page.status, 200);
    assert.match(page.text, /MOCK CHECKOUT/);
    assert.match(page.text, /Pay \$25/);
    const pay = await h.call('POST', `/api/mock-checkout/${a.json.booking_id}/pay`, { raw: `token=${encodeURIComponent(a.json.token)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(pay.status, 303);
    assert.match(pay.headers.get('location') ?? '', /\/booking\/\?id=.*result=paid/);
    const got = await h.call('GET', `/api/bookings/${a.json.booking_id}?token=${a.json.token}`);
    assert.equal(got.json.status, 'confirmed');
    assert.equal(got.json.amount_cents, 2500);
    const mail = await h.sql("SELECT subject FROM outbox WHERE to_email = 'payer@test.example' AND kind = 'booking_confirmed'");
    assert.equal(mail.length, 1);

    const b = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Canceller', email: 'cancel@test.example', quantity: 1 } });
    const full = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Third', email: 'third@test.example' } });
    assert.equal(full.status, 409);
    const cancel = await h.call('POST', `/api/mock-checkout/${b.json.booking_id}/cancel`, { body: { token: b.json.token }, headers: { accept: 'application/json' } });
    assert.equal(cancel.status, 200);
    const gone = await h.sql('SELECT status FROM bookings WHERE id = ?', b.json.booking_id);
    assert.equal(gone[0].status, 'expired');
    const third = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Third', email: 'third@test.example' } });
    assert.equal(third.status, 201);
  });

  it('rejects a wrong token', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, sessions: one(15) });
    const a = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'X', email: 'x@test.example' } });
    const bad = await h.call('POST', `/api/mock-checkout/${a.json.booking_id}/pay`, { body: { token: 'nope' } });
    assert.equal(bad.status, 403);
    const view = await h.call('GET', `/api/bookings/${a.json.booking_id}?token=nope`);
    assert.equal(view.status, 403);
  });
});

describe('free classes, series and fees', () => {
  it('free classes confirm immediately with no checkout', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, price: 0, sessions: one(16) });
    const r = await h.call('POST', '/api/bookings', { body: { class_id: c.id, name: 'Free', email: 'free@test.example', quantity: 2 } });
    assert.equal(r.status, 201);
    assert.equal(r.json.status, 'confirmed');
    assert.equal(r.json.checkout_url, undefined);
    assert.equal(r.json.amount_cents, 0);
  });

  it('whole-series pricing books every session for one price; session_id is refused', async () => {
    const s1 = nyUtc(20, '18:00');
    const s2 = nyUtc(27, '18:00');
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, kind: 'series', pricing: 'whole_series', price: 12000, capacity: 4, sessions: [{ start: s1, end: hours(s1, 2) }, { start: s2, end: hours(s2, 2) }] });
    const refused = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'A', email: 'a@test.example' } });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, 'series_only');
    const r = await h.call('POST', '/api/bookings', { body: { class_id: c.id, name: 'A', email: 'a@test.example', quantity: 2 } });
    assert.equal(r.status, 201);
    assert.equal(r.json.amount_cents, 24000);
    const d = await h.call('GET', `/api/classes/${c.slug}`);
    assert.deepEqual(d.json.sessions.map((s: any) => s.seats_left), [2, 2]);
  });

  it('fee = round(amount * fee_bps / 10000), snapshotted per booking', async () => {
    assert.equal(feeFor(1999, 3000), 600); // 599.7
    assert.equal(feeFor(1000, 3000), 300);
    assert.equal(feeFor(1005, 2500), 251); // 251.25
    assert.equal(feeFor(1, 5000), 1); // 0.5 rounds up
    assert.equal(feeFor(0, 3000), 0);
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.ai.id, price: 1999, capacity: 10, sessions: one(17) });
    const a = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Fee A', email: 'feea@test.example', quantity: 1 } });
    const admin = await h.signIn('admin@test.example');
    const put = await h.call('PUT', `/api/admin/programs/${fx.programs.ai.id}`, { body: { fee_bps: 2000 }, cookie: admin });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.json.fee_bps, 2000);
    const b = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Fee B', email: 'feeb@test.example', quantity: 3 } });
    const rows = await h.sql('SELECT id, amount_cents, fee_cents, fee_bps FROM bookings WHERE id IN (?, ?) ORDER BY created_at', a.json.booking_id, b.json.booking_id);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.deepEqual([byId[a.json.booking_id].amount_cents, byId[a.json.booking_id].fee_cents, byId[a.json.booking_id].fee_bps], [1999, 600, 3000]);
    assert.deepEqual([byId[b.json.booking_id].amount_cents, byId[b.json.booking_id].fee_cents, byId[b.json.booking_id].fee_bps], [5997, 1199, 2000]);
  });

  it('admin refund marks the booking refunded and frees the seats; summary nets refunds', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher2, program: fx.programs.onl.id, price: 1000, capacity: 1, sessions: one(18) });
    const a = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'R', email: 'r@test.example' } });
    await h.call('POST', `/api/mock-checkout/${a.json.booking_id}/pay`, { body: { token: a.json.token }, headers: { accept: 'application/json' } });
    const steward = await h.signIn('steward.onl@test.example');
    const before = await h.call('GET', '/api/admin/summary', { cookie: steward });
    const onl = before.json.programs.find((p: any) => p.program.id === fx.programs.onl.id);
    assert.equal(onl.gross_cents, 1000);
    assert.equal(onl.fee_cents, 300);
    assert.equal(onl.instructor_share_cents, 700);
    assert.equal(before.json.programs.length, 1, 'a steward only sees their own program');
    const ref = await h.call('POST', `/api/admin/bookings/${a.json.booking_id}/refund`, { body: {}, cookie: steward });
    assert.equal(ref.status, 200, ref.text);
    assert.equal(ref.json.status, 'refunded');
    const afterS = await h.call('GET', '/api/admin/summary', { cookie: steward });
    const onl2 = afterS.json.programs.find((p: any) => p.program.id === fx.programs.onl.id);
    assert.equal(onl2.fee_cents, 0);
    assert.equal(onl2.instructor_share_cents, 0);
    const again = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'R2', email: 'r2@test.example' } });
    assert.equal(again.status, 201);
  });
});
