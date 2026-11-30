import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Harness } from './helpers.ts';
import { setup } from './helpers.ts';

let h: Harness;
before(async () => {
  h = await setup();
});
after(() => h.dispose());

describe('passwordless sign-in', () => {
  it('writes the link to the outbox, returns it in DEV_MODE, and stores only a hash', async () => {
    const r = await h.call('POST', '/api/auth/request-link', { body: { email: 'Someone@Test.Example' } });
    assert.equal(r.status, 200);
    assert.match(r.json.dev_link, /\/api\/auth\/verify\?token=/);
    const token = new URL(r.json.dev_link).searchParams.get('token')!;
    const mail = await h.sql("SELECT body FROM outbox WHERE to_email = 'someone@test.example' AND kind = 'signin'");
    assert.equal(mail.length, 1);
    assert.ok(mail[0].body.includes(token));
    const rows = await h.sql("SELECT token_hash, expires_at, created_at FROM auth_tokens WHERE email = 'someone@test.example'");
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].token_hash, token);
    assert.equal(rows[0].token_hash.length, 64);
    const ttl = (Date.parse(rows[0].expires_at) - Date.parse(rows[0].created_at)) / 60000;
    assert.equal(ttl, 20);
  });

  it('verify sets an HttpOnly cookie, redirects to /account/, and the token works only once', async () => {
    const r = await h.call('POST', '/api/auth/request-link', { body: { email: 'once@test.example' } });
    const token = new URL(r.json.dev_link).searchParams.get('token')!;
    const v = await h.call('GET', `/api/auth/verify?token=${token}`);
    assert.equal(v.status, 302);
    assert.equal(v.headers.get('location'), '/account/');
    const set = v.headers.get('set-cookie') ?? '';
    assert.match(set, /school_session=/);
    assert.match(set, /HttpOnly/i);
    assert.match(set, /SameSite=Lax/i);
    const cookie = /school_session=[^;]+/.exec(set)![0];
    const me = await h.call('GET', '/api/me', { cookie });
    assert.equal(me.json.user.email, 'once@test.example');
    assert.equal(me.json.user.role, 'member');
    const again = await h.call('GET', `/api/auth/verify?token=${token}`);
    assert.equal(again.status, 302);
    assert.equal(again.headers.get('location'), '/account/?signin=invalid');
    assert.equal(again.headers.get('set-cookie'), null);
    const out = await h.call('POST', '/api/auth/logout', { cookie });
    assert.equal(out.status, 200);
    assert.equal((await h.call('GET', '/api/me', { cookie })).json.user, null);
  });

  it('expired tokens are refused', async () => {
    const r = await h.call('POST', '/api/auth/request-link', { body: { email: 'late@test.example' } });
    const token = new URL(r.json.dev_link).searchParams.get('token')!;
    await h.sql("UPDATE auth_tokens SET expires_at = ? WHERE email = 'late@test.example'", new Date(Date.now() - 1000).toISOString());
    const v = await h.call('GET', `/api/auth/verify?token=${token}`);
    assert.equal(v.headers.get('location'), '/account/?signin=invalid');
  });

  it('ADMIN_EMAILS become admins', async () => {
    const cookie = await h.signIn('admin@test.example');
    const me = await h.call('GET', '/api/me', { cookie });
    assert.equal(me.json.user.role, 'admin');
    assert.equal(me.json.is_admin, true);
  });

  it('does not return the link outside DEV_MODE', async () => {
    const prod = await setup({ DEV_MODE: '0' });
    try {
      const r = await prod.call('POST', '/api/auth/request-link', { body: { email: 'prod@test.example' } });
      assert.equal(r.status, 200);
      assert.equal(r.json.dev_link, undefined);
      assert.equal((await prod.call('GET', '/api/dev/outbox')).status, 404);
    } finally {
      await prod.dispose();
    }
  });

  it('rate-limits sign-in requests per email and per IP', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await h.call('POST', '/api/auth/request-link', { body: { email: 'spam@test.example' } })).status);
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429]);
    const ipCodes: number[] = [];
    for (let i = 0; i < 12; i++) ipCodes.push((await h.call('POST', '/api/auth/request-link', { body: { email: `ip${i}@test.example` }, ip: '192.0.2.9' })).status);
    assert.equal(ipCodes.filter((c) => c === 429).length, 2);
    const limited = await h.call('POST', '/api/auth/request-link', { body: { email: 'spam@test.example' } });
    assert.equal(limited.json.error.code, 'rate_limited');
  });

  it('blocks cross-site writes that carry the session cookie', async () => {
    const cookie = await h.signIn('csrf@test.example');
    const r = await h.call('PUT', '/api/me/profile', { body: { name: 'X' }, cookie, headers: { origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    const ok = await h.call('PUT', '/api/me/profile', { body: { name: 'X' }, cookie, headers: { origin: 'http://localhost:8791' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.user.name, 'X');
  });

  it('validates input', async () => {
    const r = await h.call('POST', '/api/auth/request-link', { body: { email: 'not-an-email' } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, 'invalid_email');
    const bad = await h.call('POST', '/api/requests', { raw: '{nope', headers: { 'content-type': 'application/json' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'invalid_json');
    const missing = await h.call('POST', '/api/applications', { body: { email: 'a@test.example' } });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error.code, 'missing_field');
  });
});
