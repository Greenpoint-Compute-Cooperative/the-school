// Stripe Connect over plain fetch (no SDK). Request builders are pure so they can be tested without a key.
// Coded against Stripe API version 2026-11-18.endive, Accounts v2 (/v2/core/accounts, /v2/core/account_links)
// and v1 Checkout Sessions / Refunds. UNTESTED against Stripe itself: no key was available.

export const STRIPE_API_VERSION = '2026-11-18.endive';
export const STRIPE_API_BASE = 'https://api.stripe.com';
export const SIGNATURE_TOLERANCE_SECONDS = 300;

type Nested = string | number | boolean | null | undefined | Nested[] | { [k: string]: Nested };

/** Stripe's form encoding: a[b][0][c]=v. */
export function formEncode(obj: Record<string, Nested>): URLSearchParams {
  const out = new URLSearchParams();
  const walk = (prefix: string, v: Nested) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(`${prefix}[${i}]`, x));
    else if (typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(prefix ? `${prefix}[${k}]` : k, x);
    else out.append(prefix, String(v));
  };
  walk('', obj as Nested);
  return out;
}

export interface CheckoutInput {
  bookingId: string;
  productName: string;
  description?: string;
  unitAmountCents: number;
  quantity: number;
  applicationFeeCents: number;
  destinationAccount: string;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  expiresAtUnix: number;
}

/** POST /v1/checkout/sessions — a destination charge: the platform charges, keeps application_fee_amount, transfers the rest. */
export function buildCheckoutSessionParams(i: CheckoutInput): URLSearchParams {
  return formEncode({
    mode: 'payment',
    client_reference_id: i.bookingId,
    customer_email: i.customerEmail,
    success_url: i.successUrl,
    cancel_url: i.cancelUrl,
    expires_at: i.expiresAtUnix,
    line_items: [
      {
        quantity: i.quantity,
        price_data: {
          currency: 'usd',
          unit_amount: i.unitAmountCents,
          product_data: { name: i.productName.slice(0, 250), ...(i.description ? { description: i.description.slice(0, 500) } : {}) },
        },
      },
    ],
    payment_intent_data: {
      application_fee_amount: i.applicationFeeCents,
      transfer_data: { destination: i.destinationAccount },
      description: i.productName.slice(0, 250),
      metadata: { booking_id: i.bookingId },
    },
    metadata: { booking_id: i.bookingId },
  });
}

/** POST /v2/core/accounts — a connected account that receives transfers (destination charges; platform is merchant of record). */
export function buildConnectedAccountBody(i: { email: string; displayName: string; instructorId: string }) {
  return {
    contact_email: i.email,
    display_name: i.displayName.slice(0, 100),
    dashboard: 'express',
    identity: { country: 'us' },
    configuration: {
      recipient: {
        capabilities: {
          stripe_balance: { stripe_transfers: { requested: true } },
        },
      },
    },
    defaults: {
      currency: 'usd',
      locales: ['en-US'],
      responsibilities: { fees_collector: 'application', losses_collector: 'application' },
    },
    metadata: { instructor_user_id: i.instructorId },
    include: ['configuration.recipient', 'requirements'],
  };
}

/** POST /v2/core/account_links — hosted onboarding. */
export function buildAccountLinkBody(i: { accountId: string; returnUrl: string; refreshUrl: string }) {
  return {
    account: i.accountId,
    use_case: {
      type: 'account_onboarding',
      account_onboarding: {
        return_url: i.returnUrl,
        refresh_url: i.refreshUrl,
      },
    },
  };
}

/** POST /v1/refunds — reverses the transfer and refunds the platform fee in proportion. */
export function buildRefundParams(i: { paymentIntent: string; amountCents?: number; bookingId: string }): URLSearchParams {
  return formEncode({
    payment_intent: i.paymentIntent,
    ...(i.amountCents ? { amount: i.amountCents } : {}),
    reverse_transfer: true,
    refund_application_fee: true,
    metadata: { booking_id: i.bookingId },
  });
}

export interface Readiness {
  transfers_status: string | null;
  payouts_status: string | null;
  ready: boolean;
  requirements_due: number;
}

/**
 * Whether a connected account can be paid through destination charges.
 * Accepts a v2 Account (configuration.recipient.capabilities...) or a v1 Account from an account.updated event.
 */
export function accountReadiness(acct: any): Readiness {
  if (!acct || typeof acct !== 'object') return { transfers_status: null, payouts_status: null, ready: false, requirements_due: 0 };
  if (acct.object === 'account') {
    const transfers = acct.capabilities?.transfers ?? null;
    const payoutsOk = acct.payouts_enabled === true;
    return {
      transfers_status: transfers,
      payouts_status: payoutsOk ? 'active' : 'inactive',
      ready: transfers === 'active' && payoutsOk,
      requirements_due: acct.requirements?.currently_due?.length ?? 0,
    };
  }
  const caps = acct.configuration?.recipient?.capabilities?.stripe_balance ?? {};
  const transfers = caps.stripe_transfers?.status ?? null;
  const payouts = caps.payouts?.status ?? acct.configuration?.merchant?.capabilities?.stripe_balance?.payouts?.status ?? null;
  const entries = acct.requirements?.entries;
  return {
    transfers_status: transfers,
    payouts_status: payouts,
    ready: transfers === 'active' && (payouts === null || payouts === 'active'),
    requirements_due: Array.isArray(entries) ? entries.length : 0,
  };
}

// ---- webhook signatures ----

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type SignatureResult = { ok: true } | { ok: false; reason: 'missing_header' | 'malformed_header' | 'timestamp_out_of_tolerance' | 'no_matching_signature' };

/**
 * Verify a Stripe-Signature header ("t=...,v1=...,v1=...,v0=...", unknown entries ignored):
 * HMAC-SHA256 over `${t}.${rawBody}` with the endpoint secret, any v1 may match, |now - t| <= tolerance.
 */
export async function verifyStripeSignature(rawBody: string, header: string | null | undefined, secret: string, nowSec: number, toleranceSec = SIGNATURE_TOLERANCE_SECONDS): Promise<SignatureResult> {
  if (!header) return { ok: false, reason: 'missing_header' };
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && /^\d+$/.test(v)) t = Number(v);
    else if (k === 'v1') v1.push(v);
  }
  if (t === null || v1.length === 0) return { ok: false, reason: 'malformed_header' };
  if (Math.abs(nowSec - t) > toleranceSec) return { ok: false, reason: 'timestamp_out_of_tolerance' };
  const expected = await hmacSha256Hex(secret, `${t}.${rawBody}`);
  return v1.some((s) => safeEqual(s, expected)) ? { ok: true } : { ok: false, reason: 'no_matching_signature' };
}

/** Build a header the way Stripe does (for tests and local tooling). */
export async function signPayload(rawBody: string, secret: string, t: number): Promise<string> {
  return `t=${t},v1=${await hmacSha256Hex(secret, `${t}.${rawBody}`)}`;
}

// ---- client ----

export interface StripeRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  form?: URLSearchParams;
  json?: unknown;
  query?: Record<string, string | string[]>;
  idempotencyKey?: string;
}

/** Build the fetch() arguments for a Stripe call. v1 paths are form-encoded, v2 paths are JSON. */
export function buildStripeFetch(secretKey: string, r: StripeRequest): { url: string; init: RequestInit } {
  const url = new URL(STRIPE_API_BASE + r.path);
  for (const [k, v] of Object.entries(r.query ?? {})) for (const x of Array.isArray(v) ? v : [v]) url.searchParams.append(k, x);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    'Stripe-Version': STRIPE_API_VERSION,
  };
  if (r.idempotencyKey) headers['Idempotency-Key'] = r.idempotencyKey;
  let body: string | undefined;
  if (r.method !== 'GET') {
    if (r.path.startsWith('/v2/')) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(r.json ?? {});
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = (r.form ?? new URLSearchParams()).toString();
    }
  }
  return { url: url.toString(), init: { method: r.method, headers, body } };
}

export class StripeError extends Error {
  status: number;
  stripeCode: string | null;
  constructor(status: number, message: string, stripeCode: string | null) {
    super(message);
    this.status = status;
    this.stripeCode = stripeCode;
  }
}

export async function stripeCall<T = any>(secretKey: string, r: StripeRequest, fetchImpl: typeof fetch = fetch): Promise<T> {
  const { url, init } = buildStripeFetch(secretKey, r);
  const res = await fetchImpl(url, init);
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = data?.error ?? {};
    throw new StripeError(res.status, err.message ?? `Stripe returned HTTP ${res.status}`, err.code ?? null);
  }
  return data as T;
}
