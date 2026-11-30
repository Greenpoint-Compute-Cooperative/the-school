// Payment provider calls for a booking, in either mode. Mock mode never leaves the Worker.
import type { Ctx } from './ctx.ts';
import { paymentsMode } from './env.ts';
import { ApiError } from './errors.ts';
import { buildCheckoutSessionParams, buildRefundParams, StripeError, stripeCall } from './stripe.ts';

export const BOOKING_PAGE = '/booking/';

export function bookingPageUrl(ctx: Ctx, bookingId: string, token: string, result?: string): string {
  const q = new URLSearchParams({ id: bookingId, token });
  if (result) q.set('result', result);
  return `${ctx.origin}${BOOKING_PAGE}?${q.toString()}`;
}

export function stripeKey(ctx: Ctx): string {
  const key = ctx.env.STRIPE_SECRET_KEY;
  if (!key) throw new ApiError(503, 'payments_unconfigured', 'Card payments are not configured yet (STRIPE_SECRET_KEY is missing).');
  return key;
}

export const stripeFetch = (ctx: Ctx): typeof fetch => ctx.env.STRIPE_FETCH ?? fetch;

export interface CheckoutArgs {
  bookingId: string;
  token: string;
  title: string;
  when: string;
  unitAmountCents: number;
  quantity: number;
  feeCents: number;
  email: string;
  destinationAccount: string | null;
  holdExpiresAt: Date;
}

export async function startCheckout(ctx: Ctx, a: CheckoutArgs): Promise<{ url: string; checkoutId: string | null }> {
  if (paymentsMode(ctx.env) === 'mock') {
    return { url: `${ctx.origin}/api/mock-checkout/${a.bookingId}?token=${encodeURIComponent(a.token)}`, checkoutId: null };
  }
  if (!a.destinationAccount) throw new ApiError(409, 'payments_unavailable', "This instructor hasn't finished setting up payouts yet.");
  const params = buildCheckoutSessionParams({
    bookingId: a.bookingId,
    productName: `${a.title} — ${a.when}`,
    description: 'The School, 29 Nassau Ave, Brooklyn',
    unitAmountCents: a.unitAmountCents,
    quantity: a.quantity,
    applicationFeeCents: a.feeCents,
    destinationAccount: a.destinationAccount,
    customerEmail: a.email,
    successUrl: bookingPageUrl(ctx, a.bookingId, a.token, 'paid'),
    cancelUrl: bookingPageUrl(ctx, a.bookingId, a.token, 'cancelled'),
    // Stripe needs at least 30 minutes; the seat hold is enforced on our side, and a late payment re-checks seats.
    expiresAtUnix: Math.floor(a.holdExpiresAt.getTime() / 1000) + 120,
  });
  try {
    const session = await stripeCall<{ id: string; url: string }>(
      stripeKey(ctx),
      { method: 'POST', path: '/v1/checkout/sessions', form: params, idempotencyKey: `checkout-${a.bookingId}` },
      stripeFetch(ctx),
    );
    return { url: session.url, checkoutId: session.id };
  } catch (e) {
    if (e instanceof StripeError) throw new ApiError(502, 'payment_provider_error', `Could not start checkout: ${e.message}`);
    throw e;
  }
}

export async function expireCheckout(ctx: Ctx, checkoutId: string | null): Promise<void> {
  if (!checkoutId || paymentsMode(ctx.env) !== 'stripe') return;
  try {
    await stripeCall(stripeKey(ctx), { method: 'POST', path: `/v1/checkout/sessions/${encodeURIComponent(checkoutId)}/expire` }, stripeFetch(ctx));
  } catch {
    // already completed or expired — the webhook settles it
  }
}

/**
 * Ask Stripe whether a Checkout Session was paid. Used when the buyer comes back to the booking page,
 * so a booking confirms even if the webhook is late or cannot reach this server.
 */
export async function checkoutPaid(ctx: Ctx, checkoutId: string | null): Promise<{ paid: boolean; paymentIntent: string | null } | null> {
  if (!checkoutId || paymentsMode(ctx.env) !== 'stripe') return null;
  try {
    const s: any = await stripeCall(stripeKey(ctx), { method: 'GET', path: `/v1/checkout/sessions/${encodeURIComponent(checkoutId)}` }, stripeFetch(ctx));
    const pi = typeof s?.payment_intent === 'string' ? s.payment_intent : (s?.payment_intent?.id ?? null);
    return { paid: s?.payment_status === 'paid', paymentIntent: pi };
  } catch {
    return null; // Stripe unreachable: leave the booking as it is
  }
}

/** Refund money that was actually collected. Mock and free bookings need no provider call. */
export async function refundPayment(
  ctx: Ctx,
  b: { id: string; payment_mode: string; stripe_payment_intent: string | null; refunded_cents: number },
  amountCents?: number,
): Promise<string | null> {
  if (b.payment_mode !== 'stripe') return null;
  if (!b.stripe_payment_intent) throw new ApiError(409, 'no_payment', 'This booking has no recorded Stripe payment to refund.');
  try {
    const r = await stripeCall<{ id: string }>(
      stripeKey(ctx),
      {
        method: 'POST',
        path: '/v1/refunds',
        form: buildRefundParams({ paymentIntent: b.stripe_payment_intent, amountCents, bookingId: b.id }),
        idempotencyKey: `refund-${b.id}-${b.refunded_cents}-${amountCents ?? 'full'}`,
      },
      stripeFetch(ctx),
    );
    return r.id;
  } catch (e) {
    if (e instanceof StripeError) throw new ApiError(502, 'payment_provider_error', `Refund failed at Stripe: ${e.message}`);
    throw e;
  }
}
