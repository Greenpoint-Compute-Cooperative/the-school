export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  /** "mock" (default) or "stripe" */
  PAYMENTS_MODE?: string;
  /** "1" returns sign-in links in API responses and enables /api/dev/* */
  DEV_MODE?: string;
  /** comma-separated */
  ADMIN_EMAILS?: string;
  /** public origin, e.g. https://classes.theschool.nyc; defaults to the request origin */
  APP_URL?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** extra allowed Origins for /mcp, comma-separated */
  MCP_ALLOWED_ORIGINS?: string;
  /** test hook: replaces fetch for Stripe calls */
  STRIPE_FETCH?: typeof fetch;
}

export type PaymentsMode = 'mock' | 'stripe';

export function paymentsMode(env: Env): PaymentsMode {
  return (env.PAYMENTS_MODE ?? '').trim().toLowerCase() === 'stripe' ? 'stripe' : 'mock';
}

export function devMode(env: Env): boolean {
  const v = (env.DEV_MODE ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

export function adminEmails(env: Env): Set<string> {
  return new Set(
    (env.ADMIN_EMAILS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export const HOLD_MINUTES = 30;
export const SIGNIN_TOKEN_MINUTES = 20;
export const INVITE_TOKEN_HOURS = 72;
export const WEB_SESSION_DAYS = 30;
