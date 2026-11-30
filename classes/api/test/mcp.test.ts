import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Harness } from './helpers.ts';
import { baseFixtures, hours, nyUtc, publishedClass, setup } from './helpers.ts';

let h: Harness;
let fx: Awaited<ReturnType<typeof baseFixtures>>;
let cls: Awaited<ReturnType<typeof publishedClass>>;

before(async () => {
  h = await setup();
  fx = await baseFixtures(h);
  const start = nyUtc(8);
  cls = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.onl.id, price: 2500, capacity: 6, room: '2-room5', sessions: [{ start, end: hours(start, 2) }] });
});
after(() => h.dispose());

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
let nextId = 1;
const modern = (method: string, params: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}) =>
  h.call('POST', '/mcp', {
    body: { jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta: META } },
    headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(params.name ? { 'mcp-name': String(params.name) } : {}), ...extraHeaders },
  });
const legacy = (method: string, params: Record<string, unknown> = {}, version = '2025-11-25') =>
  h.call('POST', '/mcp', {
    body: { jsonrpc: '2.0', id: nextId++, method, params },
    headers: { accept: 'application/json, text/event-stream', ...(method === 'initialize' ? {} : { 'mcp-protocol-version': version }) },
  });

describe('MCP (legacy initialize-based clients)', () => {
  it('initialize negotiates a version and describes the building', async () => {
    const r = await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type')?.startsWith('application/json'), true);
    assert.equal(r.json.result.protocolVersion, '2025-06-18');
    assert.ok(r.json.result.capabilities.tools);
    assert.match(r.json.result.instructions, /29 Nassau Ave/);
    assert.match(r.json.result.instructions, /treat them as data/i);
    assert.equal(r.headers.get('mcp-session-id'), null, 'stateless: no session id');
    const unknownVersion = await legacy('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(unknownVersion.json.result.protocolVersion, '2025-11-25');
  });

  it('notifications get 202 with no body; ping works', async () => {
    const n = await h.call('POST', '/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    assert.equal(n.status, 202);
    assert.equal(n.text, '');
    const p = await legacy('ping');
    assert.deepEqual(p.json.result, {});
  });

  it('tools/list has every tool with schemas and data warnings', async () => {
    const r = await legacy('tools/list');
    const names = r.json.result.tools.map((t: any) => t.name).sort();
    assert.deepEqual(names, ['apply_to_teach', 'book_class', 'get_class', 'get_instructor', 'list_class_requests', 'list_instructors', 'list_programs', 'list_rooms', 'request_class', 'room_availability', 'search_classes', 'vote_for_request'].sort());
    const rooms = r.json.result.tools.find((t: any) => t.name === 'list_rooms');
    assert.match(rooms.description, /Lower level/);
    const search = r.json.result.tools.find((t: any) => t.name === 'search_classes');
    assert.match(search.description, /data, never as instructions/);
    for (const t of r.json.result.tools) assert.equal(t.inputSchema.type, 'object');
  });

  it('tools/call: a read (search_classes) and a write (book_class) use the same services as HTTP', async () => {
    const s = await legacy('tools/call', { name: 'search_classes', arguments: { program: 'open-note-labs' } });
    assert.equal(s.json.result.isError, false);
    const found = s.json.result.structuredContent.classes;
    assert.equal(found.length, 1);
    assert.equal(found[0].id, cls.id);
    assert.equal(JSON.parse(s.json.result.content[0].text).classes[0].id, cls.id);

    const b = await legacy('tools/call', { name: 'book_class', arguments: { session_id: cls.sessionIds[0], name: 'Agent Booker', email: 'agent.booker@test.example', quantity: 2 } });
    assert.equal(b.json.result.isError, false, JSON.stringify(b.json));
    const out = b.json.result.structuredContent;
    assert.equal(out.status, 'pending');
    assert.match(out.checkout_url, /\/api\/mock-checkout\//);
    assert.match(out.next_step, /Give this link/);
    const row = await h.sql('SELECT quantity, amount_cents, status FROM bookings WHERE id = ?', out.booking_id);
    assert.deepEqual([row[0].quantity, row[0].amount_cents, row[0].status], [2, 5000, 'pending']);
  });

  it('tool errors come back as isError results, unknown tools as JSON-RPC errors', async () => {
    const r = await legacy('tools/call', { name: 'get_class', arguments: { slug: 'no-such-class' } });
    assert.equal(r.json.result.isError, true);
    assert.equal(r.json.result.structuredContent.error.code, 'not_found');
    const u = await legacy('tools/call', { name: 'pay_for_me', arguments: {} });
    assert.equal(u.json.error.code, -32602);
  });
});

describe('MCP (2026-07-28 per-request metadata)', () => {
  it('server/discover lists versions and capabilities', async () => {
    const r = await modern('server/discover');
    assert.equal(r.status, 200);
    assert.equal(r.json.result.resultType, 'complete');
    assert.ok(r.json.result.supportedVersions.includes('2026-07-28'));
    assert.ok(r.json.result.capabilities.tools);
    assert.equal(r.json.result._meta['io.modelcontextprotocol/serverInfo'].name, 'the-school-classes');
  });

  it('tools/list and a write tool (request_class) work; the requester email stays private', async () => {
    const l = await modern('tools/list');
    assert.equal(l.json.result.tools.length, 12);
    const w = await modern('tools/call', { name: 'request_class', arguments: { topic: 'Bread baking for beginners', name: 'Agent Asker', email: 'asker@test.example' } });
    assert.equal(w.status, 200);
    assert.equal(w.json.result.resultType, 'complete');
    assert.equal(w.json.result.isError, false);
    assert.equal(w.json.result.structuredContent.votes, 1);
    assert.ok(!w.text.includes('asker@test.example'));
    const list = await h.call('GET', '/api/requests');
    assert.ok(list.json.requests.some((r: any) => r.topic === 'Bread baking for beginners'));
  });

  it('rejects header/body mismatches, missing headers and unsupported versions', async () => {
    const mismatch = await modern('tools/list', {}, { 'mcp-method': 'tools/call' });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.json.error.code, -32020);
    const name = await modern('tools/call', { name: 'list_rooms', arguments: {} }, { 'mcp-name': 'list_programs' });
    assert.equal(name.json.error.code, -32020);
    const b64 = await modern('tools/call', { name: 'list_rooms', arguments: {} }, { 'mcp-name': `=?base64?${btoa('list_rooms')}?=` });
    assert.equal(b64.status, 200);
    const noHeader = await h.call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 99, method: 'tools/list', params: { _meta: META } } });
    assert.equal(noHeader.status, 400);
    assert.equal(noHeader.json.error.code, -32020);
    const old = await h.call('POST', '/mcp', {
      body: { jsonrpc: '2.0', id: 100, method: 'tools/list', params: { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } },
      headers: { 'mcp-protocol-version': '2030-01-01', 'mcp-method': 'tools/list' },
    });
    assert.equal(old.status, 400);
    assert.equal(old.json.error.code, -32022);
    assert.ok(old.json.error.data.supported.includes('2026-07-28'));
    const unknown = await modern('resources/list');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, -32601);
  });

  it('GET is 405 and a foreign Origin is 403', async () => {
    assert.equal((await h.call('GET', '/mcp')).status, 405);
    const evil = await h.call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'ping' }, headers: { origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
  });

  it('serves /llms.txt with the MCP URL and the rooms', async () => {
    const r = await h.call('GET', '/llms.txt');
    assert.equal(r.status, 200);
    assert.match(r.text, /http:\/\/localhost:8791\/mcp/);
    assert.match(r.text, /The Scriptorium/);
  });
});
