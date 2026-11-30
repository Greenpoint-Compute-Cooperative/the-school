// Program descriptions (led by, covers) and the mailing-list signup.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Harness } from './helpers.ts';
import { baseFixtures, setup } from './helpers.ts';

let h: Harness;
const cookies: Record<string, string> = {};

before(async () => {
  h = await setup();
  await baseFixtures(h);
  for (const who of ['steward.onl', 'steward.ai', 'member', 'admin']) cookies[who] = await h.signIn(`${who}@test.example`);
});
after(() => h.dispose());

describe('programs', () => {
  it('a steward sets who leads their program and what it covers; the public list shows it', async () => {
    const r = await h.call('PUT', '/api/admin/programs/open-note-labs', { body: { led_by: 'A Person', covers: ['Lectures', ' Reading groups ', ''] }, cookie: cookies['steward.onl'] });
    assert.equal(r.status, 200, r.text);
    const list = await h.call('GET', '/api/programs');
    const p = list.json.programs.find((x: any) => x.slug === 'open-note-labs');
    assert.equal(p.led_by, 'A Person');
    assert.deepEqual(p.covers, ['Lectures', 'Reading groups']);
    assert.equal('stewards' in p, false);
  });

  it("a steward of another program can't edit it, and covers must be a short list", async () => {
    const other = await h.call('PUT', '/api/admin/programs/open-note-labs', { body: { led_by: 'Someone else' }, cookie: cookies['steward.ai'] });
    assert.equal(other.status, 403);
    const bad = await h.call('PUT', '/api/admin/programs/open-note-labs', { body: { covers: 'Lectures' }, cookie: cookies['steward.onl'] });
    assert.equal(bad.status, 400);
  });
});

describe('mailing list', () => {
  it('signs up once per email, updates interests on a repeat, and rejects unknown programs', async () => {
    const a = await h.call('POST', '/api/subscribe', { body: { email: 'Reader@Test.example', programs: ['open-note-labs'] } });
    assert.equal(a.status, 201, a.text);
    const b = await h.call('POST', '/api/subscribe', { body: { email: 'reader@test.example', programs: ['open-note-labs', 'the-school'] } });
    assert.equal(b.status, 201, b.text);
    const bad = await h.call('POST', '/api/subscribe', { body: { email: 'x@test.example', programs: ['nope'] } });
    assert.equal(bad.status, 400);
    const noEmail = await h.call('POST', '/api/subscribe', { body: {} });
    assert.equal(noEmail.status, 400);

    const list = await h.call('GET', '/api/admin/subscribers', { cookie: cookies.admin });
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.count, 1);
    assert.deepEqual(list.json.subscribers[0].programs, ['open-note-labs', 'the-school']);
  });

  it('only admins can read the list', async () => {
    assert.equal((await h.call('GET', '/api/admin/subscribers')).status, 401);
    assert.equal((await h.call('GET', '/api/admin/subscribers', { cookie: cookies.member })).status, 403);
    assert.equal((await h.call('GET', '/api/admin/subscribers', { cookie: cookies['steward.onl'] })).status, 403);
  });
});
