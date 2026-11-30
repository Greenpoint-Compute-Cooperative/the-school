import { app } from './app.ts';
import { makeCtx, pruneRateLimits } from './ctx.ts';
import { run } from './db.ts';
import type { Env } from './env.ts';
import { sweepExpired } from './services/bookings.ts';

/** Every 5 minutes: release lapsed seat holds and prune old rate-limit, token and session rows. */
export async function housekeeping(env: Env, now = new Date()): Promise<{ expired: number }> {
  const ctx = makeCtx(env, { origin: env.APP_URL ?? 'http://localhost:8791', ip: 'cron', via: 'cron', now });
  const expired = await sweepExpired(ctx);
  await pruneRateLimits(ctx);
  await run(env.DB, 'DELETE FROM auth_tokens WHERE expires_at < ?', new Date(now.getTime() - 86400000).toISOString());
  await run(env.DB, 'DELETE FROM web_sessions WHERE expires_at < ?', now.toISOString());
  return { expired };
}

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(housekeeping(env));
  },
} satisfies ExportedHandler<Env>;
