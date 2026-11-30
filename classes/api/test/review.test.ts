// Permissions, the human approval steps, and room conflicts.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Harness } from './helpers.ts';
import { baseFixtures, hours, nyLocal, nyUtc, publishedClass, setup } from './helpers.ts';

let h: Harness;
let fx: Awaited<ReturnType<typeof baseFixtures>>;
const cookies: Record<string, string> = {};

before(async () => {
  h = await setup();
  fx = await baseFixtures(h);
  for (const who of ['teacher', 'teacher2', 'steward.onl', 'steward.ai', 'member', 'admin']) cookies[who] = await h.signIn(`${who}@test.example`);
});
after(() => h.dispose());

const draft = (over: Record<string, unknown> = {}) => ({
  program_id: 'open-note-labs',
  title: 'Slow Reading Circle',
  summary: 'We read slowly.',
  description: 'A one-off evening.',
  kind: 'one_time',
  price_cents: 2000,
  capacity: 12,
  room_id: '2-room4',
  tags: ['reading'],
  schedule: { start: nyLocal(21, '18:00'), duration_minutes: 90 },
  ...over,
});

describe('who can do what', () => {
  it('public and members cannot create classes; approved instructors can', async () => {
    assert.equal((await h.call('POST', '/api/me/classes', { body: draft() })).status, 401);
    assert.equal((await h.call('GET', '/api/me/classes')).status, 401);
    const m = await h.call('POST', '/api/me/classes', { body: draft(), cookie: cookies.member });
    assert.equal(m.status, 403);
    const t = await h.call('POST', '/api/me/classes', { body: draft(), cookie: cookies.teacher });
    assert.equal(t.status, 201, t.text);
    assert.equal(t.json.status, 'draft');
  });

  it('a class is public only once a steward of its program approves it (never automatically)', async () => {
    const t = await h.call('POST', '/api/me/classes', { body: draft({ title: 'Approval Path Class' }), cookie: cookies.teacher });
    const id = t.json.id;
    const slug = t.json.slug;
    assert.equal((await h.call('GET', `/api/classes/${slug}`)).status, 404);
    // only the owner can submit
    assert.equal((await h.call('POST', `/api/me/classes/${id}/submit`, { cookie: cookies.teacher2 })).status, 403);
    const sub = await h.call('POST', `/api/me/classes/${id}/submit`, { cookie: cookies.teacher });
    assert.equal(sub.json.status, 'pending');
    assert.equal((await h.call('GET', `/api/classes/${slug}`)).status, 404, 'pending is not public');
    assert.ok(!(await h.call('GET', '/api/classes')).json.classes.some((c: any) => c.id === id));
    // the owner can still preview it
    assert.equal((await h.call('GET', `/api/classes/${slug}`, { cookie: cookies.teacher })).status, 200);
    // public / member / instructor / steward of ANOTHER program: refused
    assert.equal((await h.call('POST', `/api/admin/classes/${id}/decision`, { body: { decision: 'approve' } })).status, 401);
    assert.equal((await h.call('POST', `/api/admin/classes/${id}/decision`, { body: { decision: 'approve' }, cookie: cookies.member })).status, 403);
    assert.equal((await h.call('POST', `/api/admin/classes/${id}/decision`, { body: { decision: 'approve' }, cookie: cookies.teacher })).status, 403);
    assert.equal((await h.call('POST', `/api/admin/classes/${id}/decision`, { body: { decision: 'approve' }, cookie: cookies['steward.ai'] })).status, 403);
    // the AI steward doesn't even see it in their queue
    const aiQueue = await h.call('GET', '/api/admin/classes', { cookie: cookies['steward.ai'] });
    assert.ok(!aiQueue.json.classes.some((c: any) => c.id === id));
    const onlQueue = await h.call('GET', '/api/admin/classes', { cookie: cookies['steward.onl'] });
    assert.ok(onlQueue.json.classes.some((c: any) => c.id === id));
    // the right steward approves
    const ok = await h.call('POST', `/api/admin/classes/${id}/decision`, { body: { decision: 'approve', note: 'Welcome' }, cookie: cookies['steward.onl'] });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.status, 'published');
    assert.equal((await h.call('GET', `/api/classes/${slug}`)).status, 200);
    const mail = await h.sql("SELECT 1 FROM outbox WHERE to_email = 'teacher@test.example' AND kind = 'class_approved'");
    assert.equal(mail.length, 1);
  });

  it('admins can decide any program; declining needs a note; published classes are locked', async () => {
    const t = await h.call('POST', '/api/me/classes', { body: draft({ title: 'Admin Path', program_id: 'nyc-creative-ai-forum', room_id: '2-room6', schedule: { start: nyLocal(22, '18:00'), duration_minutes: 60 } }), cookie: cookies.teacher2 });
    await h.call('POST', `/api/me/classes/${t.json.id}/submit`, { cookie: cookies.teacher2 });
    const noNote = await h.call('POST', `/api/admin/classes/${t.json.id}/decision`, { body: { decision: 'decline' }, cookie: cookies.admin });
    assert.equal(noNote.status, 400);
    const dec = await h.call('POST', `/api/admin/classes/${t.json.id}/decision`, { body: { decision: 'decline', note: 'Please add a description' }, cookie: cookies.admin });
    assert.equal(dec.json.status, 'declined');
    const edit = await h.call('PUT', `/api/me/classes/${t.json.id}`, { body: { description: 'Now with a description.' }, cookie: cookies.teacher2 });
    assert.equal(edit.status, 200, edit.text);
    await h.call('POST', `/api/me/classes/${t.json.id}/submit`, { cookie: cookies.teacher2 });
    const ok = await h.call('POST', `/api/admin/classes/${t.json.id}/decision`, { body: { decision: 'approve' }, cookie: cookies.admin });
    assert.equal(ok.json.status, 'published');
    const locked = await h.call('PUT', `/api/me/classes/${t.json.id}`, { body: { title: 'Sneaky retitle' }, cookie: cookies.teacher2 });
    assert.equal(locked.status, 409);
    assert.equal(locked.json.error.code, 'class_locked');
    const cap = await h.call('PUT', `/api/me/classes/${t.json.id}`, { body: { capacity: 20 }, cookie: cookies.teacher2 });
    assert.equal(cap.json.capacity, 20);
  });

  it('rosters show attendee emails only to the instructor, stewards of the program and admins', async () => {
    const c = await publishedClass(h, { instructor: fx.users.teacher, program: fx.programs.onl.id, price: 0, room: '2-room8', sessions: [{ start: nyUtc(23), end: hours(nyUtc(23), 1) }] });
    await h.call('POST', '/api/bookings', { body: { session_id: c.sessionIds[0], name: 'Roster Person', email: 'roster.person@test.example' } });
    const path = `/api/me/classes/${c.id}/roster`;
    assert.equal((await h.call('GET', path)).status, 401);
    assert.equal((await h.call('GET', path, { cookie: cookies.member })).status, 403);
    assert.equal((await h.call('GET', path, { cookie: cookies.teacher2 })).status, 403);
    assert.equal((await h.call('GET', path, { cookie: cookies['steward.ai'] })).status, 403);
    for (const who of ['teacher', 'steward.onl', 'admin']) {
      const r = await h.call('GET', path, { cookie: cookies[who] });
      assert.equal(r.status, 200, who);
      assert.equal(r.json.sessions[0].attendees[0].email, 'roster.person@test.example');
    }
  });

  it('public endpoints never include anyone’s email', async () => {
    await h.call('POST', '/api/requests', { body: { topic: 'Pottery wheel basics', name: 'Private Person', email: 'private.person@test.example' } });
    const paths = ['/api/classes', '/api/instructors', '/api/instructors/teacher', '/api/requests', '/api/sessions', '/api/programs', '/api/rooms', '/api/calendar.ics', '/llms.txt'];
    const classes = (await h.call('GET', '/api/classes')).json.classes;
    for (const c of classes) paths.push(`/api/classes/${c.slug}`);
    for (const p of paths) {
      const r = await h.call('GET', p);
      assert.equal(r.status, 200, p);
      assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/.test(r.text.replace(/@theschool\.nyc/g, '')), `${p} leaked an email`);
    }
  });

  it('application approval creates the instructor and queues a sign-in email; stewards of other programs cannot decide', async () => {
    const a = await h.call('POST', '/api/applications', { body: { name: 'New Teacher', email: 'new.teacher@test.example', program: 'open-note-labs', what_teach: 'A workshop on reading maps of old Brooklyn.' } });
    assert.equal(a.status, 201);
    assert.equal(a.json.status, 'pending');
    const id = a.json.application_id;
    assert.equal((await h.call('POST', `/api/admin/applications/${id}/decision`, { body: { decision: 'approve' }, cookie: cookies['steward.ai'] })).status, 403);
    assert.equal((await h.call('POST', `/api/admin/applications/${id}/decision`, { body: { decision: 'approve' }, cookie: cookies.teacher })).status, 403);
    const list = await h.call('GET', '/api/admin/applications', { cookie: cookies['steward.onl'] });
    assert.ok(list.json.applications.some((x: any) => x.id === id));
    const ok = await h.call('POST', `/api/admin/applications/${id}/decision`, { body: { decision: 'approve', note: 'Yes please' }, cookie: cookies['steward.onl'] });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.instructor_slug, 'new-teacher');
    const user = await h.sql("SELECT role FROM users WHERE email = 'new.teacher@test.example'");
    assert.equal(user[0].role, 'instructor');
    const mail = await h.sql("SELECT body FROM outbox WHERE to_email = 'new.teacher@test.example' AND kind = 'application_approved'");
    assert.equal(mail.length, 1);
    const link = /http:\/\/localhost:8791\/api\/auth\/verify\?token=([A-Za-z0-9_-]+)/.exec(mail[0].body);
    assert.ok(link, 'email contains a sign-in link');
    const v = await h.call('GET', `/api/auth/verify?token=${link![1]}`);
    assert.equal(v.status, 302);
    const cookie = /school_session=[^;]+/.exec(v.headers.get('set-cookie') ?? '')![0];
    const create = await h.call('POST', '/api/me/classes', { body: draft({ title: 'From a new instructor' }), cookie });
    assert.equal(create.status, 201);
    const again = await h.call('POST', `/api/admin/applications/${id}/decision`, { body: { decision: 'decline', note: 'x' }, cookie: cookies.admin });
    assert.equal(again.status, 409);
  });

  it('room capacity is admin-only', async () => {
    assert.equal((await h.call('PUT', '/api/admin/rooms/2-room3', { body: { capacity: 25 }, cookie: cookies['steward.onl'] })).status, 403);
    const r = await h.call('PUT', '/api/admin/rooms/2-room3', { body: { capacity: 25 }, cookie: cookies.admin });
    assert.equal(r.status, 200);
    assert.equal(r.json.capacity, 25);
  });
});

describe('rooms', () => {
  it('approval fails with 409 when a session overlaps a published class in the same room', async () => {
    const start = nyUtc(30, '18:00');
    await publishedClass(h, { instructor: fx.users.teacher2, program: fx.programs.school.id, room: '2-room2', sessions: [{ start, end: hours(start, 2) }] });
    // a weekly class whose 2nd session (day 30, 19:00-20:00) overlaps
    const t = await h.call('POST', '/api/me/classes', {
      body: draft({
        title: 'Clashing Weekly',
        kind: 'recurring',
        room_id: '2-room2',
        schedule: { weekday: new Date(Date.parse(start)).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' }), start_time: '19:00', duration_minutes: 60, starts_on: nyLocal(23).slice(0, 10), count: 3 },
      }),
      cookie: cookies.teacher,
    });
    assert.equal(t.status, 201, t.text);
    await h.call('POST', `/api/me/classes/${t.json.id}/submit`, { cookie: cookies.teacher });
    const queue = await h.call('GET', '/api/admin/classes', { cookie: cookies['steward.onl'] });
    const pending = queue.json.classes.find((c: any) => c.id === t.json.id);
    assert.equal(pending.room_conflicts.length, 1, 'the review screen shows the clash before approving');
    const r = await h.call('POST', `/api/admin/classes/${t.json.id}/decision`, { body: { decision: 'approve' }, cookie: cookies['steward.onl'] });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'room_conflict');
    assert.equal(r.json.error.details.conflicts.length, 1);
    // choosing another room works
    const ok = await h.call('POST', `/api/admin/classes/${t.json.id}/decision`, { body: { decision: 'approve', room_id: '2-room4' }, cookie: cookies['steward.onl'] });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.room.id, '2-room4');
  });

  it('back-to-back sessions (one ends as the next starts) do not conflict', async () => {
    const start = nyUtc(33, '18:00');
    await publishedClass(h, { instructor: fx.users.teacher2, program: fx.programs.school.id, room: 'll-g4', sessions: [{ start, end: hours(start, 1) }] });
    const t = await h.call('POST', '/api/me/classes', { body: draft({ title: 'Right After', room_id: 'll-g4', schedule: { start: nyLocal(33, '19:00'), duration_minutes: 60 } }), cookie: cookies.teacher });
    await h.call('POST', `/api/me/classes/${t.json.id}/submit`, { cookie: cookies.teacher });
    const ok = await h.call('POST', `/api/admin/classes/${t.json.id}/decision`, { body: { decision: 'approve' }, cookie: cookies.admin });
    assert.equal(ok.status, 200, ok.text);
  });

  it('availability lists busy times for a room', async () => {
    const start = nyUtc(35, '10:00');
    await publishedClass(h, { instructor: fx.users.teacher2, program: fx.programs.school.id, room: 'll-kitchen', sessions: [{ start, end: hours(start, 3) }] });
    const r = await h.call('GET', `/api/rooms/ll-kitchen/availability?from=${encodeURIComponent(nyUtc(34))}&to=${encodeURIComponent(nyUtc(36))}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.busy.length, 1);
    assert.equal(r.json.busy[0].starts_at, start);
    assert.match(r.json.busy[0].local, /10 AM – 1 PM E[SD]T/);
    assert.equal((await h.call('GET', '/api/rooms/nope/availability')).status, 404);
  });
});
