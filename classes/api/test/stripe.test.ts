// Stripe request building and webhook verification, with fixtures and a fake fetch. Nothing here talks to Stripe.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  accountReadiness,
  buildAccountLinkBody,
  buildCheckoutSessionParams,
  buildConnectedAccountBody,
  buildRefundParams,
  buildStripeFetch,
  signPayload,
  STRIPE_API_VERSION,
  verifyStripeSignature,
} from '../src/stripe.ts';
import type { Harness } from './helpers.ts';
import { baseFixtures, hours, nyLocal, nyUtc, publishedClass, setup } from './helpers.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/stripe-webhook.json', import.meta.url), 'utf8'));
fixture.secret = fixture.secret_parts.join(''); // split in the file so secret scanners don't flag a made-up value

describe('Stripe request building', () => {
  it('Checkout Session is a destination charge with the platform fee', () => {
    const p = buildCheckoutSessionParams({
      bookingId: 'bkg_1',
      productName: 'Creative Coding Night — Tue, Dec 1, 7 – 9 PM EST',
      unitAmountCents: 1500,
      quantity: 2,
      applicationFeeCents: 900,
      destinationAccount: 'acct_123',
      customerEmail: 'a@example.com',
      successUrl: 'https://x.test/booking/?id=bkg_1&token=t&result=paid',
      cancelUrl: 'https://x.test/booking/?id=bkg_1&token=t&result=cancelled',
      expiresAtUnix: 1800000000,
    });
    const get = (k: string) => p.get(k);
    assert.equal(get('mode'), 'payment');
    assert.equal(get('line_items[0][price_data][unit_amount]'), '1500');
    assert.equal(get('line_items[0][quantity]'), '2');
    assert.equal(get('line_items[0][price_data][currency]'), 'usd');
    assert.equal(get('payment_intent_data[application_fee_amount]'), '900');
    assert.equal(get('payment_intent_data[transfer_data][destination]'), 'acct_123');
    assert.equal(get('payment_intent_data[metadata][booking_id]'), 'bkg_1');
    assert.equal(get('client_reference_id'), 'bkg_1');
    assert.equal(get('metadata[booking_id]'), 'bkg_1');
    assert.equal(get('expires_at'), '1800000000');
    assert.equal(get('payment_method_types[0]'), null);
    assert.equal(get('success_url'), 'https://x.test/booking/?id=bkg_1&token=t&result=paid');
    assert.equal(p.get('payment_intent_data[on_behalf_of]'), null, 'platform stays merchant of record');
  });

  it('v1 calls are form-encoded, v2 calls are JSON, both pinned to the API version', () => {
    const v1 = buildStripeFetch('sk_test_x', { method: 'POST', path: '/v1/refunds', form: buildRefundParams({ paymentIntent: 'pi_1', bookingId: 'bkg_1' }), idempotencyKey: 'k1' });
    const h1 = v1.init.headers as Record<string, string>;
    assert.equal(v1.url, 'https://api.stripe.com/v1/refunds');
    assert.equal(h1.Authorization, 'Bearer sk_test_x');
    assert.equal(h1['Stripe-Version'], STRIPE_API_VERSION);
    assert.equal(h1['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(h1['Idempotency-Key'], 'k1');
    const body = new URLSearchParams(String(v1.init.body));
    assert.equal(body.get('payment_intent'), 'pi_1');
    assert.equal(body.get('reverse_transfer'), 'true');
    assert.equal(body.get('refund_application_fee'), 'true');
    assert.equal(body.get('amount'), null, 'full refund by default');
    assert.equal(buildRefundParams({ paymentIntent: 'pi_1', bookingId: 'b', amountCents: 500 }).get('amount'), '500');

    const v2 = buildStripeFetch('sk_test_x', { method: 'POST', path: '/v2/core/accounts', json: buildConnectedAccountBody({ email: 'i@example.com', displayName: 'Ina', instructorId: 'usr_1' }) });
    assert.equal((v2.init.headers as Record<string, string>)['Content-Type'], 'application/json');
    const acct = JSON.parse(String(v2.init.body));
    assert.equal(acct.dashboard, 'express');
    assert.equal(acct.configuration.recipient.capabilities.stripe_balance.stripe_transfers.requested, true);
    assert.deepEqual(acct.defaults.responsibilities, { fees_collector: 'application', losses_collector: 'application' });
    assert.equal(acct.identity.country, 'us');

    const link = buildAccountLinkBody({ accountId: 'acct_1', returnUrl: 'https://x/r', refreshUrl: 'https://x/f' });
    assert.equal(link.use_case.type, 'account_onboarding');
    assert.equal('configurations' in link.use_case.account_onboarding, false);

    const get = buildStripeFetch('sk', { method: 'GET', path: '/v2/core/accounts/acct_1', query: { include: ['configuration.recipient', 'requirements'] } });
    assert.equal(get.url, 'https://api.stripe.com/v2/core/accounts/acct_1?include=configuration.recipient&include=requirements');
    assert.equal(get.init.body, undefined);
  });

  it('reads account readiness from v2 accounts and v1 account.updated payloads', () => {
    assert.equal(accountReadiness({ object: 'v2.core.account', configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } } } } }).ready, true);
    assert.equal(accountReadiness({ object: 'v2.core.account', configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'pending' } } } } } }).ready, false);
    assert.equal(accountReadiness({ object: 'v2.core.account', configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' }, payouts: { status: 'restricted' } } } } } }).ready, false);
    assert.equal(accountReadiness({ object: 'account', capabilities: { transfers: 'active' }, payouts_enabled: true }).ready, true);
    assert.equal(accountReadiness({ object: 'account', capabilities: { transfers: 'active' }, payouts_enabled: false }).ready, false);
  });
});

describe('Stripe webhook signatures', () => {
  it('accepts the fixture (signature computed independently with node:crypto)', async () => {
    const expected = createHmac('sha256', fixture.secret).update(`${fixture.t}.${fixture.payload}`).digest('hex');
    assert.ok(fixture.header.includes(`v1=${expected}`));
    assert.deepEqual(await verifyStripeSignature(fixture.payload, fixture.header, fixture.secret, fixture.t + 10), { ok: true });
  });

  it('rejects tampering, wrong secrets, stale timestamps and malformed headers', async () => {
    const r = (body: string, header: string | null, secret = fixture.secret, now = fixture.t) => verifyStripeSignature(body, header, secret, now);
    assert.deepEqual(await r(fixture.payload.replace('"paid"', '"unpaid"'), fixture.header), { ok: false, reason: 'no_matching_signature' });
    assert.deepEqual(await r(fixture.payload, fixture.header, 'whsec_wrong'), { ok: false, reason: 'no_matching_signature' });
    assert.deepEqual(await r(fixture.payload, fixture.header, fixture.secret, fixture.t + 301), { ok: false, reason: 'timestamp_out_of_tolerance' });
    assert.deepEqual(await r(fixture.payload, fixture.header, fixture.secret, fixture.t - 301), { ok: false, reason: 'timestamp_out_of_tolerance' });
    assert.deepEqual(await r(fixture.payload, null), { ok: false, reason: 'missing_header' });
    assert.deepEqual(await r(fixture.payload, 'v1=abc'), { ok: false, reason: 'malformed_header' });
    assert.deepEqual(await r(fixture.payload, `t=${fixture.t}`), { ok: false, reason: 'malformed_header' });
  });

  it('accepts any matching v1 among several (secret rotation) and ignores unknown entries', async () => {
    const good = createHmac('sha256', fixture.secret).update(`${fixture.t}.${fixture.payload}`).digest('hex');
    const header = `t=${fixture.t},v1=${'0'.repeat(64)},v1=${good},destination=we_x,payload=abc123`;
    assert.deepEqual(await verifyStripeSignature(fixture.payload, header, fixture.secret, fixture.t), { ok: true });
  });
});

describe('stripe mode end to end (fake Stripe)', () => {
  let h: Harness;
  let fx: Awaited<ReturnType<typeof baseFixtures>>;
  const calls: { url: string; method: string; headers: Record<string, string>; body: string | undefined }[] = [];
  const secret = 'whsec_e2e_secret';
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body as string | undefined });
    const path = new URL(url).pathname;
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/v1/checkout/sessions') return json({ id: `cs_test_${calls.length}`, url: `https://checkout.stripe.com/c/pay/cs_test_${calls.length}` });
    if (path === '/v1/refunds') return json({ id: 're_test_1', status: 'succeeded' });
    if (path === '/v2/core/accounts' && init.method === 'POST') return json({ id: 'acct_new_1', object: 'v2.core.account' });
    if (path === '/v2/core/account_links') return json({ object: 'v2.core.account_link', url: 'https://connect.stripe.com/d/setup/e/acct_new_1/x' });
    if (path === '/v2/core/accounts/acct_new_1') return json({ id: 'acct_new_1', object: 'v2.core.account', configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } } } } });
    if (path.endsWith('/expire')) return json({ id: 'cs', status: 'expired' });
    return json({ error: { message: `unexpected ${path}` } }, 400);
  }) as unknown as typeof fetch;

  before(async () => {
    h = await setup({ PAYMENTS_MODE: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: secret, STRIPE_FETCH: fakeFetch });
    fx = await baseFixtures(h);
  });
  after(() => h.dispose());

  const signed = async (event: unknown) => {
    const raw = JSON.stringify(event);
    return { raw, headers: { 'stripe-signature': await signPayload(raw, secret, Math.floor(Date.now() / 1000)), 'content-type': 'application/json' } };
  };

  it('a booking creates a Checkout Session with application_fee_amount = round(amount * fee_bps / 10000)', async () => {
    const start = nyUtc(9);
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, price: 1999, sessions: [{ start, end: hours(start, 2) }] });
    const r = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Card', email: 'card@test.example', quantity: 3 } });
    assert.equal(r.status, 201, r.text);
    assert.match(r.json.checkout_url, /^https:\/\/checkout\.stripe\.com\//);
    const call = calls.find((x) => x.url.endsWith('/v1/checkout/sessions'))!;
    const p = new URLSearchParams(call.body);
    assert.equal(p.get('payment_intent_data[application_fee_amount]'), String(Math.round((1999 * 3 * 3000) / 10000)));
    assert.equal(p.get('payment_intent_data[transfer_data][destination]'), 'acct_test_teacher');
    assert.equal(call.headers['Idempotency-Key'], `checkout-${r.json.booking_id}`);

    // webhook: completed → confirmed; replay is a no-op; bad signature is refused
    const event = { id: 'evt_e2e_1', type: 'checkout.session.completed', data: { object: { id: 'cs_x', client_reference_id: r.json.booking_id, payment_status: 'paid', payment_intent: 'pi_e2e_1' } } };
    const s = await signed(event);
    const w = await h.call('POST', '/api/stripe/webhook', { raw: s.raw, headers: s.headers });
    assert.equal(w.status, 200, w.text);
    assert.equal(w.json.outcome.confirmed, true);
    const dup = await h.call('POST', '/api/stripe/webhook', { raw: s.raw, headers: s.headers });
    assert.equal(dup.json.duplicate, true);
    const forged = await h.call('POST', '/api/stripe/webhook', { raw: s.raw.replace('paid', 'PAID'), headers: s.headers });
    assert.equal(forged.status, 400);
    const row = await h.sql('SELECT status, stripe_payment_intent FROM bookings WHERE id = ?', r.json.booking_id);
    assert.deepEqual([row[0].status, row[0].stripe_payment_intent], ['confirmed', 'pi_e2e_1']);

    // refund reverses the transfer and the application fee
    const admin = await h.signIn('admin@test.example');
    const ref = await h.call('POST', `/api/admin/bookings/${r.json.booking_id}/refund`, { body: {}, cookie: admin });
    assert.equal(ref.status, 200, ref.text);
    const rc = calls.find((x) => x.url.endsWith('/v1/refunds'))!;
    const rp = new URLSearchParams(rc.body);
    assert.equal(rp.get('payment_intent'), 'pi_e2e_1');
    assert.equal(rp.get('reverse_transfer'), 'true');
    assert.equal(rp.get('refund_application_fee'), 'true');
  });

  it('checkout.session.expired expires the hold', async () => {
    const start = nyUtc(10);
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, price: 1000, sessions: [{ start, end: hours(start, 1) }] });
    const r = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Exp', email: 'exp@test.example' } });
    const s = await signed({ id: 'evt_e2e_2', type: 'checkout.session.expired', data: { object: { id: 'cs_y', client_reference_id: r.json.booking_id } } });
    const w = await h.call('POST', '/api/stripe/webhook', { raw: s.raw, headers: s.headers });
    assert.equal(w.json.outcome.expired, true);
    const row = await h.sql('SELECT status FROM bookings WHERE id = ?', r.json.booking_id);
    assert.equal(row[0].status, 'expired');
  });

  it('paid classes need the instructor’s payouts enabled, to book and to be listed', async () => {
    const start = nyUtc(11);
    await h.sql('UPDATE instructors SET payouts_enabled = 0, stripe_account_id = NULL WHERE user_id = ?', fx.users.teacher2);
    const c = await publishedClass(h, { instructor: fx.users.teacher2, program: fx.programs.school.id, price: 1000, sessions: [{ start, end: hours(start, 1) }] });
    const r = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'N', email: 'n@test.example' } });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'payments_unavailable');

    const t2 = await h.signIn('teacher2@test.example');
    const cls = await h.call('POST', '/api/me/classes', { body: { program_id: 'the-school', title: 'Paid Pending', kind: 'one_time', price_cents: 1500, capacity: 5, room_id: 'll-g2', schedule: { start: nyLocal(25), duration_minutes: 60 } }, cookie: t2 });
    // a paid class can't even be sent for review until the teacher has set up payouts
    const blocked = await h.call('POST', `/api/me/classes/${cls.json.id}/submit`, { cookie: t2 });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error.code, 'payouts_required');
    const admin = await h.signIn('admin@test.example');

    // onboarding: creates a v2 account, returns the hosted link; status reads the capability and unblocks approval
    const ob = await h.call('POST', '/api/me/stripe/onboard', { cookie: t2 });
    assert.equal(ob.status, 200, ob.text);
    assert.match(ob.json.url, /^https:\/\/connect\.stripe\.com\//);
    const created = calls.find((x) => x.url.endsWith('/v2/core/accounts') && x.method === 'POST')!;
    assert.equal(JSON.parse(created.body!).configuration.recipient.capabilities.stripe_balance.stripe_transfers.requested, true);
    const st = await h.call('GET', '/api/me/stripe/status', { cookie: t2 });
    assert.equal(st.json.ready, true);
    const sub = await h.call('POST', `/api/me/classes/${cls.json.id}/submit`, { cookie: t2 });
    assert.equal(sub.status, 200, sub.text);
    const ok = await h.call('POST', `/api/admin/classes/${cls.json.id}/decision`, { body: { decision: 'approve' }, cookie: admin });
    assert.equal(ok.status, 200, ok.text);
  });

  it('a payment that lands after the hold lapsed into a full class is refunded automatically', async () => {
    const start = nyUtc(12);
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.school.id, price: 1000, capacity: 1, sessions: [{ start, end: hours(start, 1) }] });
    const a = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Late', email: 'late@test.example' } });
    await h.sql('UPDATE bookings SET hold_expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), a.json.booking_id);
    const b = await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'OnTime', email: 'ontime@test.example' } });
    assert.equal(b.status, 201);
    const before = calls.filter((x) => x.url.endsWith('/v1/refunds')).length;
    const s = await signed({ id: 'evt_e2e_3', type: 'checkout.session.completed', data: { object: { client_reference_id: a.json.booking_id, payment_status: 'paid', payment_intent: 'pi_late' } } });
    const w = await h.call('POST', '/api/stripe/webhook', { raw: s.raw, headers: s.headers });
    assert.equal(w.json.outcome.refunded, true);
    assert.equal(calls.filter((x) => x.url.endsWith('/v1/refunds')).length, before + 1);
    const row = await h.sql('SELECT status FROM bookings WHERE id = ?', a.json.booking_id);
    assert.equal(row[0].status, 'refunded');
  });
});
