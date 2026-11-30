// npm run smoke — exercises a running `npm run dev` server (after `npm run seed`) end to end over real HTTP:
// every public GET, sign-in, an instructor creating and submitting a class, an admin approving it,
// a paid booking through the mock checkout, a free booking, and MCP initialize / tools/list / tools/call.
const BASE = process.env.BASE_URL ?? 'http://127.0.0.1:8791';
let failures = 0;
const log = (ok: boolean, what: string, extra = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${extra ? ` — ${extra}` : ''}`);
};

async function req(method: string, path: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    redirect: 'manual',
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

async function signIn(email: string): Promise<string> {
  const r = await req('POST', '/api/auth/request-link', { email });
  const token = new URL(r.json.dev_link).searchParams.get('token')!;
  const v = await req('GET', `/api/auth/verify?token=${token}`);
  return /school_session=[^;]+/.exec(v.headers.get('set-cookie') ?? '')![0];
}

for (const p of ['/api/programs', '/api/rooms', '/api/rooms/2-room3/availability', '/api/instructors', '/api/instructors/otto-brassbell', '/api/classes', '/api/classes?free=1', '/api/classes?q=zine', '/api/classes/sample-coding', '/api/sessions', '/api/calendar.ics', '/api/requests?sort=new', '/api/me', '/llms.txt']) {
  const r = await req('GET', p);
  log(r.status === 200, `GET ${p}`, String(r.status));
}

const admin = await signIn('admin@example.com');
const juniper = await signIn('juniper.quillfeather@example.com');
const me = await req('GET', '/api/me', undefined, juniper);
log(me.json?.instructor?.slug === 'juniper-quillfeather', 'sample instructor signs in');

const day = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
const created = await req('POST', '/api/me/classes', { program_id: 'the-school', title: `Smoke Test Class ${Date.now()}`, kind: 'one_time', price_cents: 2200, capacity: 3, room_id: 'll-g4', schedule: { start: `${day}T18:00`, duration_minutes: 90 } }, juniper);
log(created.status === 201, 'instructor creates a draft', created.json?.error?.message ?? created.json?.status);
const id = created.json?.id;
const sub = await req('POST', `/api/me/classes/${id}/submit`, {}, juniper);
log(sub.json?.status === 'pending', 'instructor submits');
const dec = await req('POST', `/api/admin/classes/${id}/decision`, { decision: 'approve', note: 'smoke' }, admin);
log(dec.json?.status === 'published', 'admin approves', dec.json?.error?.message ?? '');
const detail = await req('GET', `/api/classes/${created.json?.slug}`);
const sessionId = detail.json?.sessions?.[0]?.id;
log(!!sessionId, 'class is public with a session', detail.json?.sessions?.[0]?.local);

const book = await req('POST', '/api/bookings', { session_id: sessionId, name: 'Smoke Buyer', email: 'smoke.buyer@example.com', quantity: 2 });
log(book.status === 201 && book.json?.status === 'pending', 'paid booking is pending with a checkout link', book.json?.checkout_url);
const page = await fetch(book.json.checkout_url);
log(page.status === 200 && (await page.text()).includes('MOCK CHECKOUT'), 'mock checkout page renders');
const pay = await req('POST', `/api/mock-checkout/${book.json.booking_id}/pay`, { token: book.json.token }, undefined, { accept: 'application/json' });
log(pay.json?.result?.confirmed === true, 'Pay confirms');
const status = await req('GET', `/api/bookings/${book.json.booking_id}?token=${book.json.token}`);
log(status.json?.status === 'confirmed', 'booking status page data', `${status.json?.amount_label}, ${status.json?.sessions?.[0]?.local}`);
const full = await req('POST', '/api/bookings', { session_id: sessionId, name: 'Smoke Two', email: 'smoke.two@example.com', quantity: 2 });
log(full.status === 409, 'cannot oversell (1 seat left, asked for 2)', full.json?.error?.message);
const roster = await req('GET', `/api/me/classes/${id}/roster`, undefined, juniper);
log(roster.json?.sessions?.[0]?.attendees?.length === 1, 'instructor sees the roster');
const free = await req('POST', '/api/bookings', { class_id: 'sample-openstudio', name: 'Free Person', email: 'free.person@example.com' });
log(free.json?.status === 'confirmed', 'free class confirms at once');

const mcp = (body: unknown, headers: Record<string, string> = {}) => req('POST', '/mcp', body, undefined, { accept: 'application/json, text/event-stream', ...headers });
const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
log(init.json?.result?.protocolVersion === '2025-11-25', 'MCP initialize');
const tools = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2025-11-25' });
log(tools.json?.result?.tools?.length === 12, 'MCP tools/list', String(tools.json?.result?.tools?.length));
const search = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_classes', arguments: { q: 'coding' } } }, { 'mcp-protocol-version': '2025-11-25' });
log(search.json?.result?.structuredContent?.classes?.length >= 1, 'MCP tools/call search_classes');
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
const disc = await mcp({ jsonrpc: '2.0', id: 4, method: 'server/discover', params: { _meta: meta } }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' });
log(disc.json?.result?.resultType === 'complete', 'MCP 2026-07-28 server/discover');

const cancel = await req('POST', `/api/me/classes/${id}/cancel`, { note: 'smoke test cleanup' }, juniper);
log(cancel.json?.class?.status === 'cancelled' && cancel.json?.refunds?.every((r: any) => r.ok), 'instructor cancels; paid seats refunded (mock)');

console.log(failures ? `\n${failures} check(s) failed` : '\nall smoke checks passed');
process.exit(failures ? 1 : 0);
