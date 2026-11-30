// Mock checkout pages, Stripe Connect onboarding/status, and the Stripe webhook.
import { requireInstructor } from './auth.ts';
import { bookingPageUrl, stripeFetch, stripeKey } from './checkout.ts';
import type { Ctx } from './ctx.ts';
import { audit, nowIso } from './ctx.ts';
import { first, run } from './db.ts';
import { paymentsMode } from './env.ts';
import { ApiError, badRequest, forbidden, notFound } from './errors.ts';
import type { BookingRow } from './services/bookings.ts';
import { bookingView, confirmBooking, expireBooking, refundUnplaceable } from './services/bookings.ts';
import { accountReadiness, buildAccountLinkBody, buildConnectedAccountBody, StripeError, stripeCall, verifyStripeSignature } from './stripe.ts';
import { escapeHtml, sha256Hex } from './util.ts';

// ---- mock checkout ----

async function mockBooking(ctx: Ctx, id: string, token: unknown): Promise<BookingRow> {
  if (paymentsMode(ctx.env) !== 'mock') throw notFound('Mock checkout is only available when PAYMENTS_MODE=mock.');
  const b = await first<BookingRow>(ctx.db, 'SELECT * FROM bookings WHERE id = ?', id);
  if (!b) throw notFound('No such booking.');
  if (typeof token !== 'string' || (await sha256Hex(token)) !== b.token_hash) throw forbidden('This checkout link is not valid.');
  return b;
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}
.box{border:1px solid #ccc;border-radius:8px;padding:1.25rem}.tag{display:inline-block;background:#fde68a;padding:.1rem .5rem;border-radius:4px;font-size:.8rem}
button{font:inherit;padding:.6rem 1.2rem;border-radius:6px;border:1px solid #222;cursor:pointer;margin-right:.5rem}
.pay{background:#222;color:#fff}small{color:#666}</style></head><body>${body}</body></html>`;
}

/** GET /api/mock-checkout/:id?token= — stands in for Stripe Checkout in local development. */
export async function mockCheckoutPage(ctx: Ctx, id: string, token: unknown): Promise<string> {
  const b = await mockBooking(ctx, id, token);
  const v = await bookingView(ctx, b);
  const t = escapeHtml(String(token));
  const sessions = v.sessions.map((s) => `<li>${escapeHtml(s.local)}${s.room ? ` — ${escapeHtml(s.room.name)}` : ''}</li>`).join('');
  const actionable = v.status === 'pending';
  return page(
    'Mock checkout',
    `<p><span class="tag">MOCK CHECKOUT — no real payment</span></p>
<div class="box"><h1 style="margin-top:0;font-size:1.3rem">${escapeHtml(v.class.title)}</h1>
<ul>${sessions}</ul>
<p>${v.quantity} seat${v.quantity === 1 ? '' : 's'} · <strong>${escapeHtml(v.amount_label)}</strong></p>
<p>Booking for ${escapeHtml(v.name)} &lt;${escapeHtml(v.email)}&gt;</p>
${
  actionable
    ? `<p><small>Seats are held until ${escapeHtml(new Date(v.hold_expires_at!).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }))} New York time.</small></p>
<form method="post" action="/api/mock-checkout/${escapeHtml(b.id)}/pay" style="display:inline"><input type="hidden" name="token" value="${t}"><button class="pay" type="submit">Pay ${escapeHtml(v.amount_label)}</button></form>
<form method="post" action="/api/mock-checkout/${escapeHtml(b.id)}/cancel" style="display:inline"><input type="hidden" name="token" value="${t}"><button type="submit">Cancel</button></form>`
    : `<p>This booking is <strong>${escapeHtml(v.status)}</strong>.</p><p><a href="${escapeHtml(bookingPageUrl(ctx, b.id, String(token)))}">See the booking</a></p>`
}</div>`,
  );
}

/** POST /api/mock-checkout/:id/pay — same path as checkout.session.completed. Returns where to redirect. */
export async function mockPay(ctx: Ctx, id: string, token: unknown): Promise<{ redirect: string; result: unknown }> {
  const b = await mockBooking(ctx, id, token);
  const result = await confirmBooking(ctx, b.id, { paymentIntent: `pi_mock_${b.id}`, token: String(token) });
  return { redirect: bookingPageUrl(ctx, b.id, String(token), result.confirmed ? 'paid' : 'expired'), result };
}

/** POST /api/mock-checkout/:id/cancel — same path as checkout.session.expired. */
export async function mockCancel(ctx: Ctx, id: string, token: unknown): Promise<{ redirect: string }> {
  const b = await mockBooking(ctx, id, token);
  await expireBooking(ctx, b.id);
  return { redirect: bookingPageUrl(ctx, b.id, String(token), 'cancelled') };
}

// ---- Stripe Connect onboarding ----

/** POST /api/me/stripe/onboard → {url} */
export async function onboard(ctx: Ctx): Promise<{ url: string; mode: string }> {
  const { user, instructor } = await requireInstructor(ctx);
  if (paymentsMode(ctx.env) === 'mock') {
    return { url: `${ctx.origin}/api/mock-stripe/onboard`, mode: 'mock' };
  }
  const key = stripeKey(ctx);
  let accountId = instructor.stripe_account_id;
  try {
    if (!accountId) {
      const acct = await stripeCall<{ id: string }>(
        key,
        { method: 'POST', path: '/v2/core/accounts', json: buildConnectedAccountBody({ email: user.email, displayName: instructor.display_name, instructorId: user.id }), idempotencyKey: `acct-${user.id}` },
        stripeFetch(ctx),
      );
      accountId = acct.id;
      await run(ctx.db, 'UPDATE instructors SET stripe_account_id = ?, updated_at = ? WHERE user_id = ?', accountId, nowIso(ctx), user.id);
      await audit(ctx, 'stripe.account_create', 'instructor', user.id, { account: accountId });
    }
    const link = await stripeCall<{ url: string }>(
      key,
      {
        method: 'POST',
        path: '/v2/core/account_links',
        json: buildAccountLinkBody({ accountId, returnUrl: `${ctx.origin}/account/?stripe=return`, refreshUrl: `${ctx.origin}/account/?stripe=refresh` }),
      },
      stripeFetch(ctx),
    );
    return { url: link.url, mode: 'stripe' };
  } catch (e) {
    if (e instanceof StripeError) throw new ApiError(502, 'payment_provider_error', `Stripe: ${e.message}`);
    throw e;
  }
}

/** GET /api/mock-stripe/onboard — pretends onboarding finished. */
export async function mockOnboardComplete(ctx: Ctx): Promise<string> {
  if (paymentsMode(ctx.env) !== 'mock') throw notFound();
  const { user } = await requireInstructor(ctx);
  await run(ctx.db, 'UPDATE instructors SET stripe_account_id = COALESCE(stripe_account_id, ?), payouts_enabled = 1, updated_at = ? WHERE user_id = ?', `acct_mock_${user.id}`, nowIso(ctx), user.id);
  return `${ctx.origin}/account/?stripe=return`;
}

/** GET /api/me/stripe/status */
export async function stripeStatus(ctx: Ctx) {
  const { user, instructor } = await requireInstructor(ctx);
  if (paymentsMode(ctx.env) === 'mock' || !instructor.stripe_account_id) {
    return {
      mode: paymentsMode(ctx.env),
      account_connected: !!instructor.stripe_account_id,
      payouts_enabled: !!instructor.payouts_enabled,
      ready: !!instructor.stripe_account_id && !!instructor.payouts_enabled,
    };
  }
  let acct: unknown;
  try {
    acct = await stripeCall(
      stripeKey(ctx),
      { method: 'GET', path: `/v2/core/accounts/${encodeURIComponent(instructor.stripe_account_id)}`, query: { include: ['configuration.recipient', 'requirements'] } },
      stripeFetch(ctx),
    );
  } catch (e) {
    if (e instanceof StripeError) throw new ApiError(502, 'payment_provider_error', `Stripe: ${e.message}`);
    throw e;
  }
  const r = accountReadiness(acct);
  if (r.ready !== !!instructor.payouts_enabled) {
    await run(ctx.db, 'UPDATE instructors SET payouts_enabled = ?, updated_at = ? WHERE user_id = ?', r.ready ? 1 : 0, nowIso(ctx), user.id);
  }
  return { mode: 'stripe', account_connected: true, payouts_enabled: r.ready, ready: r.ready, transfers_status: r.transfers_status, payouts_status: r.payouts_status, requirements_due: r.requirements_due };
}

// ---- webhook ----

/** POST /api/stripe/webhook — verifies the signature on the raw body, then settles bookings. Idempotent per event id. */
export async function stripeWebhook(ctx: Ctx, rawBody: string, signature: string | null) {
  const secret = ctx.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new ApiError(503, 'webhook_unconfigured', 'STRIPE_WEBHOOK_SECRET is not set.');
  const check = await verifyStripeSignature(rawBody, signature, secret, Math.floor(ctx.now.getTime() / 1000));
  if (!check.ok) throw badRequest('invalid_signature', `Webhook signature check failed: ${check.reason}.`);
  let event: any;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw badRequest('invalid_body', 'Webhook body is not JSON.');
  }
  if (!event?.id || !event?.type) throw badRequest('invalid_body', 'Not a Stripe event.');
  const fresh = await run(ctx.db, 'INSERT INTO stripe_events (id, type, received_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', event.id, event.type, nowIso(ctx));
  if (!fresh) return { received: true, duplicate: true };

  const obj = event.data?.object ?? {};
  const bookingId: string | undefined = obj.client_reference_id ?? obj.metadata?.booking_id;
  const pi = typeof obj.payment_intent === 'string' ? obj.payment_intent : (obj.payment_intent?.id ?? null);
  let outcome: unknown = 'ignored';
  try {
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        if (!bookingId) break;
        if (event.type === 'checkout.session.completed' && obj.payment_status !== 'paid') {
          outcome = 'awaiting_async_payment';
          break;
        }
        const r = await confirmBooking(ctx, bookingId, { paymentIntent: pi });
        if (!r.confirmed) {
          await refundUnplaceable(ctx, bookingId, pi);
          outcome = { confirmed: false, refunded: true, reason: r.reason };
        } else outcome = r;
        break;
      }
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed':
        if (bookingId) outcome = { expired: await expireBooking(ctx, bookingId) };
        break;
      case 'account.updated': {
        const r = accountReadiness(obj);
        if (obj.id) {
          await run(ctx.db, 'UPDATE instructors SET payouts_enabled = ?, updated_at = ? WHERE stripe_account_id = ?', r.ready ? 1 : 0, nowIso(ctx), obj.id);
          outcome = { account: obj.id, ready: r.ready };
        }
        break;
      }
      default:
        break;
    }
  } catch (e) {
    // let Stripe retry: forget the event so the retry is processed
    await run(ctx.db, 'DELETE FROM stripe_events WHERE id = ?', event.id);
    throw e;
  }
  await audit(ctx, 'stripe.webhook', 'stripe_event', event.id, { type: event.type, booking_id: bookingId ?? null });
  return { received: true, type: event.type, outcome };
}
