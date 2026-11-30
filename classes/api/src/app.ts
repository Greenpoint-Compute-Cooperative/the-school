// HTTP routes. Each route builds a Ctx and calls a service function; MCP tools call the same functions.
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { endSession, me, requestLink, requireAdmin, requireManager, SESSION_COOKIE, updateProfile, userFromSessionToken, verifyLoginToken } from './auth.ts';
import type { Ctx } from './ctx.ts';
import { makeCtx } from './ctx.ts';
import { all } from './db.ts';
import type { Env } from './env.ts';
import { devMode, paymentsMode } from './env.ts';
import { ApiError, forbidden, notFound } from './errors.ts';
import { llmsTxt } from './llms.ts';
import { allowedOrigin, handleMcp } from './mcp.ts';
import { mockCancel, mockCheckoutPage, mockOnboardComplete, mockPay, onboard, stripeStatus, stripeWebhook } from './payments.ts';
import { adminPrograms, createProgram, summary, updateProgram, updateRoom } from './services/admin.ts';
import { adminListBookings, adminRefund, cancelPendingBooking, createBooking, getBooking } from './services/bookings.ts';
import { calendarIcs, getClass, getInstructor, listClasses, listInstructors, listPrograms, listRooms, listSessions, roomAvailability } from './services/catalog.ts';
import { adminListClasses, cancelClass, createClass, decideClass, myClasses, roster, submitClass, updateClass } from './services/classes.ts';
import { claimRequest, createApplication, createRequest, decideApplication, listApplications, listRequests, listSubscribers, subscribe, voteRequest } from './services/community.ts';
import { clientIp } from './util.ts';
import { asObject } from './validate.ts';

type HonoEnv = { Bindings: Env; Variables: { ctx: Ctx } };
type C = Context<HonoEnv>;

export const app = new Hono<HonoEnv>();

// Build the request context; resolve the signed-in user from the session cookie.
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  const raw = getCookie(c, SESSION_COOKIE);
  const now = new Date();
  const user = raw ? await userFromSessionToken(c.env, c.env.DB, raw, now) : null;
  c.set('ctx', makeCtx(c.env, { origin: url.origin, ip: clientIp(c.req.raw), user, now }));
  await next();
});

// CSRF: state-changing /api requests carrying a session cookie must come from our own origin.
app.use('/api/*', async (c, next) => {
  const m = c.req.method;
  if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS' && getCookie(c, SESSION_COOKIE) && !c.req.path.startsWith('/api/stripe/')) {
    const origin = c.req.header('origin');
    const ctx = c.get('ctx');
    const self = new URL(c.req.url).origin;
    if (origin && origin !== self && origin !== ctx.origin) throw forbidden('Cross-site request blocked.');
  }
  await next();
});

app.onError((err, c) => {
  if (err instanceof ApiError) {
    return c.json({ error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } }, err.status as 400);
  }
  console.error(err);
  return c.json({ error: { code: 'internal', message: 'Something went wrong on our side.' } }, 500);
});

const ctxOf = (c: C) => c.get('ctx');
const q = (c: C) => c.req.query();
async function body(c: C): Promise<Record<string, unknown>> {
  const type = c.req.header('content-type') ?? '';
  if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) {
    const form = await c.req.parseBody();
    return Object.fromEntries(Object.entries(form).map(([k, v]) => [k, typeof v === 'string' ? v : '']));
  }
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    return asObject(JSON.parse(text));
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(400, 'invalid_json', 'The request body is not valid JSON.');
  }
}

// ---- public ----

app.get('/api', (c) => c.json({ name: 'The School — classes API', docs: '/api/README', mcp: `${ctxOf(c).origin}/mcp`, payments_mode: paymentsMode(c.env) }));
app.get('/api/programs', async (c) => c.json({ programs: await listPrograms(ctxOf(c)) }));
app.get('/api/rooms', async (c) => c.json({ rooms: await listRooms(ctxOf(c)) }));
app.get('/api/rooms/:id/availability', async (c) => c.json(await roomAvailability(ctxOf(c), c.req.param('id'), q(c))));
app.get('/api/instructors', async (c) => c.json({ instructors: await listInstructors(ctxOf(c)) }));
app.get('/api/instructors/:slug', async (c) => c.json(await getInstructor(ctxOf(c), c.req.param('slug'))));
app.get('/api/classes', async (c) => c.json({ classes: await listClasses(ctxOf(c), q(c)) }));
app.get('/api/classes/:slug', async (c) => c.json(await getClass(ctxOf(c), c.req.param('slug'))));
app.get('/api/sessions', async (c) => c.json(await listSessions(ctxOf(c), q(c))));
app.get('/api/calendar.ics', async (c) =>
  c.body(await calendarIcs(ctxOf(c), q(c)), 200, { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'inline; filename="the-school-classes.ics"' }),
);
app.get('/api/requests', async (c) => c.json({ requests: await listRequests(ctxOf(c), q(c)) }));
app.post('/api/requests', async (c) => c.json(await createRequest(ctxOf(c), await body(c)), 201));
app.post('/api/subscribe', async (c) => c.json(await subscribe(ctxOf(c), await body(c)), 201));
app.get('/api/admin/subscribers', async (c) => c.json(await listSubscribers(ctxOf(c))));
app.post('/api/requests/:id/vote', async (c) => c.json(await voteRequest(ctxOf(c), c.req.param('id'), await body(c))));
app.post('/api/applications', async (c) => c.json(await createApplication(ctxOf(c), await body(c)), 201));
app.post('/api/bookings', async (c) => c.json(await createBooking(ctxOf(c), await body(c)), 201));
app.get('/api/bookings/:id', async (c) => c.json(await getBooking(ctxOf(c), c.req.param('id'), c.req.query('token'))));
app.post('/api/bookings/:id/cancel', async (c) => {
  const b = await body(c);
  return c.json(await cancelPendingBooking(ctxOf(c), c.req.param('id'), c.req.query('token') ?? b.token));
});
app.post('/api/stripe/webhook', async (c) => c.json(await stripeWebhook(ctxOf(c), await c.req.text(), c.req.header('stripe-signature') ?? null)));

// ---- mock payments (PAYMENTS_MODE=mock only) ----

app.get('/api/mock-checkout/:id', async (c) => c.html(await mockCheckoutPage(ctxOf(c), c.req.param('id'), c.req.query('token'))));
app.post('/api/mock-checkout/:id/pay', async (c) => {
  const b = await body(c);
  const r = await mockPay(ctxOf(c), c.req.param('id'), b.token ?? c.req.query('token'));
  return (c.req.header('accept') ?? '').includes('application/json') ? c.json(r) : c.redirect(r.redirect, 303);
});
app.post('/api/mock-checkout/:id/cancel', async (c) => {
  const b = await body(c);
  const r = await mockCancel(ctxOf(c), c.req.param('id'), b.token ?? c.req.query('token'));
  return (c.req.header('accept') ?? '').includes('application/json') ? c.json(r) : c.redirect(r.redirect, 303);
});
app.get('/api/mock-stripe/onboard', async (c) => c.redirect(await mockOnboardComplete(ctxOf(c)), 302));

// ---- auth ----

app.post('/api/auth/request-link', async (c) => c.json(await requestLink(ctxOf(c), await body(c))));
app.get('/api/auth/verify', async (c) => {
  const ctx = ctxOf(c);
  try {
    const { sessionToken, maxAge } = await verifyLoginToken(ctx, c.req.query('token') ?? '');
    setCookie(c, SESSION_COOKIE, sessionToken, { httpOnly: true, secure: new URL(c.req.url).protocol === 'https:', sameSite: 'Lax', path: '/', maxAge });
    return c.redirect('/account/', 302);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'invalid_token') return c.redirect('/account/?signin=invalid', 302);
    throw e;
  }
});
app.post('/api/auth/logout', async (c) => {
  await endSession(c.env.DB, getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  return c.json({ ok: true });
});
app.get('/api/me', async (c) => c.json({ ...(await me(ctxOf(c))), payments_mode: paymentsMode(c.env) }));

// ---- instructor ----

app.put('/api/me/profile', async (c) => c.json(await updateProfile(ctxOf(c), await body(c))));
app.post('/api/me/stripe/onboard', async (c) => c.json(await onboard(ctxOf(c))));
app.get('/api/me/stripe/status', async (c) => c.json(await stripeStatus(ctxOf(c))));
app.get('/api/me/classes', async (c) => c.json({ classes: await myClasses(ctxOf(c)) }));
app.post('/api/me/classes', async (c) => c.json(await createClass(ctxOf(c), await body(c)), 201));
app.put('/api/me/classes/:id', async (c) => c.json(await updateClass(ctxOf(c), c.req.param('id'), await body(c))));
app.post('/api/me/classes/:id/submit', async (c) => c.json(await submitClass(ctxOf(c), c.req.param('id'))));
app.post('/api/me/classes/:id/cancel', async (c) => c.json(await cancelClass(ctxOf(c), c.req.param('id'), await body(c))));
app.get('/api/me/classes/:id/roster', async (c) => c.json(await roster(ctxOf(c), c.req.param('id'))));
app.get('/api/me/bookings', async (c) => {
  const ctx = ctxOf(c);
  if (!ctx.user) throw new ApiError(401, 'unauthorized', 'Sign in first.');
  const rows = await all(
    ctx.db,
    `SELECT b.id, b.status, b.scope, b.quantity, b.amount_cents, b.created_at, c.slug AS class_slug, c.title AS class_title, s.starts_at
     FROM bookings b JOIN classes c ON c.id = b.class_id LEFT JOIN sessions s ON s.id = b.session_id
     WHERE b.email = ? AND b.status IN ('confirmed', 'pending', 'refunded') ORDER BY b.created_at DESC LIMIT 200`,
    ctx.user.email,
  );
  return c.json({ bookings: rows });
});
app.post('/api/requests/:id/claim', async (c) => c.json(await claimRequest(ctxOf(c), c.req.param('id'), await body(c))));

// ---- stewards and admins ----

app.get('/api/admin/applications', async (c) => c.json({ applications: await listApplications(ctxOf(c), q(c)) }));
app.post('/api/admin/applications/:id/decision', async (c) => c.json(await decideApplication(ctxOf(c), c.req.param('id'), await body(c))));
app.get('/api/admin/classes', async (c) => c.json({ classes: await adminListClasses(ctxOf(c), q(c)) }));
app.post('/api/admin/classes/:id/decision', async (c) => c.json(await decideClass(ctxOf(c), c.req.param('id'), await body(c))));
app.get('/api/admin/bookings', async (c) => {
  const { programIds } = await requireManager(ctxOf(c));
  return c.json({ bookings: await adminListBookings(ctxOf(c), programIds, q(c)) });
});
app.post('/api/admin/bookings/:id/refund', async (c) => c.json(await adminRefund(ctxOf(c), c.req.param('id'), await body(c))));
app.put('/api/admin/rooms/:id', async (c) => c.json(await updateRoom(ctxOf(c), c.req.param('id'), await body(c))));
app.get('/api/admin/summary', async (c) => c.json(await summary(ctxOf(c))));
app.get('/api/admin/programs', async (c) => c.json({ programs: await adminPrograms(ctxOf(c)) }));
app.post('/api/admin/programs', async (c) => c.json(await createProgram(ctxOf(c), await body(c)), 201));
app.put('/api/admin/programs/:id', async (c) => c.json(await updateProgram(ctxOf(c), c.req.param('id'), await body(c))));
app.get('/api/admin/audit', async (c) => {
  const ctx = ctxOf(c);
  requireAdmin(ctx);
  return c.json({ entries: await all(ctx.db, 'SELECT * FROM audit_log ORDER BY id DESC LIMIT 200') });
});

// ---- development helpers (DEV_MODE=1 only) ----

app.get('/api/dev/outbox', async (c) => {
  if (!devMode(c.env)) throw notFound();
  // on a shared test site the outbox holds real testers' sign-in links: admins only unless the address is private
  const host = new URL(c.req.url).hostname;
  if (!(host === 'localhost' || host === '127.0.0.1' || host.startsWith('100.'))) requireAdmin(ctxOf(c));
  const to = c.req.query('to');
  const rows = await all(
    c.env.DB,
    `SELECT id, to_email AS "to", subject, body, kind, created_at FROM outbox ${to ? 'WHERE to_email = ?' : ''} ORDER BY created_at DESC LIMIT 100`,
    ...(to ? [to.toLowerCase()] : []),
  );
  return c.json({ emails: rows });
});

// ---- MCP and llms.txt ----

app.post('/mcp', async (c) => {
  const ctx = { ...ctxOf(c), user: null, via: 'mcp' as const };
  if (!allowedOrigin(ctx, c.req.header('origin') ?? null)) {
    return c.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed' } }, 403);
  }
  const r = await handleMcp(ctx, c.req.raw.headers, await c.req.text());
  if (r.body === null) return c.body(null, 202);
  return c.json(r.body, r.status as 200);
});
app.on(['GET', 'DELETE', 'PUT', 'PATCH'], '/mcp', (c) => c.body('Use POST for MCP requests.', 405, { allow: 'POST' }));
app.get('/llms.txt', async (c) => c.text(await llmsTxt(ctxOf(c))));

// ---- everything else ----

app.all('/api/*', () => {
  throw notFound('No such API endpoint.');
});
// Pretty URLs for one class or one teacher: the same static page reads the slug from the path.
const PRETTY: Record<string, string> = { classes: '/class/', teachers: '/teacher/' };
app.all('*', async (c) => {
  const m = /^\/(classes|teachers)\/[^/]+\/?$/.exec(new URL(c.req.url).pathname);
  if (m && c.env.ASSETS) return c.env.ASSETS.fetch(new Request(new URL(PRETTY[m[1]!]!, c.req.url), { headers: c.req.raw.headers }));
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return c.text('Not found', 404);
});

export default app;
