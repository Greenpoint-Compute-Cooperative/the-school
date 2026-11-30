// npm run seed — applies migrations to the local D1 and loads sample data (all marked is_sample = 1).
// Re-running replaces the sample data (dates move to the next six weeks from today) and keeps everything else.
// The three programs are real names and are upserted, not replaced. Admins come from ADMIN_EMAILS in .dev.vars.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDate, localToUtc, weeklyOccurrences } from '../src/time.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const now = new Date();
const nowIso = now.toISOString();
const q = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const sql: string[] = [];
const insert = (table: string, row: Record<string, unknown>) =>
  sql.push(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(q).join(', ')});`);

function devVars(): Record<string, string> {
  const p = join(root, '.dev.vars');
  if (!existsSync(p)) return {};
  return Object.fromEntries(
    readFileSync(p, 'utf8')
      .split(/\r?\n/)
      .filter((l) => /^\s*[A-Z_]+\s*=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]),
  );
}

// ---- remove old sample data (children first) ----
const SAMPLE_USERS = '(SELECT id FROM users WHERE is_sample = 1)';
const SAMPLE_CLASSES = `(SELECT id FROM classes WHERE is_sample = 1 OR instructor_id IN ${SAMPLE_USERS})`;
sql.push(
  "DELETE FROM request_votes WHERE request_id IN (SELECT id FROM class_requests WHERE is_sample = 1);",
  'DELETE FROM class_requests WHERE is_sample = 1;',
  `UPDATE class_requests SET claimed_by = NULL, class_id = NULL, status = 'open' WHERE claimed_by IN ${SAMPLE_USERS} OR class_id IN ${SAMPLE_CLASSES};`,
  `DELETE FROM bookings WHERE is_sample = 1 OR class_id IN ${SAMPLE_CLASSES};`,
  `DELETE FROM sessions WHERE class_id IN ${SAMPLE_CLASSES};`,
  `DELETE FROM classes WHERE id IN ${SAMPLE_CLASSES};`,
  `UPDATE classes SET decided_by = NULL WHERE decided_by IN ${SAMPLE_USERS};`,
  'DELETE FROM applications WHERE is_sample = 1;',
  `UPDATE applications SET decided_by = NULL WHERE decided_by IN ${SAMPLE_USERS};`,
  'DELETE FROM program_stewards WHERE user_id IN (SELECT id FROM users WHERE is_sample = 1);',
  'DELETE FROM web_sessions WHERE user_id IN (SELECT id FROM users WHERE is_sample = 1);',
  'DELETE FROM instructors WHERE is_sample = 1;',
  'DELETE FROM users WHERE is_sample = 1;',
);

// ---- programs (real names; blurbs are placeholders until the programs write their own) ----
const programs = [
  { id: 'prg_open_note_labs', slug: 'open-note-labs', name: 'Open Note Labs', blurb: 'A school inside The School: lectures, workshops, short courses and reading groups, proposed by the people who want to teach them.', led_by: 'Lauren', covers: ['Lectures', 'Workshops', '4- and 8-week courses', 'Reading groups'] },
  { id: 'prg_nyc_creative_ai', slug: 'nyc-creative-ai-forum', name: 'NYC Creative AI Forum', blurb: 'A monthly gathering of artists and builders working with AI, with talks, demos and hands-on nights. It grew out of ComfyUI NYC.', led_by: 'Eric Tang (Livepeer) and Xuelong Mu (ZeroSpace)', covers: ['AI image and video tools', 'Real-time and generative video', 'Artist talks and demos', 'Hands-on workshops'] },
  { id: 'prg_the_school', slug: 'the-school', name: 'The School', blurb: 'Classes hosted by The School itself, for anything that does not sit inside another program.', led_by: "The School's team", covers: ['Craft and making', 'Food and the kitchen', 'Music and performance', 'Open studios'] },
];
for (const p of programs) {
  sql.push(
    `INSERT INTO programs (id, slug, name, blurb, fee_bps, created_at, updated_at) VALUES (${[p.id, p.slug, p.name, p.blurb, 3000, nowIso, nowIso].map(q).join(', ')})
     ON CONFLICT(slug) DO NOTHING;`,
    `UPDATE programs SET blurb = ${q(p.blurb)}, led_by = ${q(p.led_by)}, covers = ${q(JSON.stringify(p.covers))} WHERE slug = ${q(p.slug)};`,
  );
}
const prog = (slug: string) => `(SELECT id FROM programs WHERE slug = ${q(slug)})`;

// ---- admins from ADMIN_EMAILS ----
const vars = { ...devVars(), ...process.env };
for (const email of (vars.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
  sql.push(`INSERT INTO users (id, email, name, role, created_at) VALUES (${q(`usr_admin_${createHash('sha256').update(email).digest('hex').slice(0, 10)}`)}, ${q(email)}, '', 'admin', ${q(nowIso)}) ON CONFLICT(email) DO UPDATE SET role = 'admin';`);
}

// ---- sample people (fictional; @example.com addresses) ----
const people = [
  { id: 'usr_sample_juniper', email: 'juniper.quillfeather@example.com', name: 'Juniper Quillfeather', role: 'instructor' },
  { id: 'usr_sample_otto', email: 'otto.brassbell@example.com', name: 'Otto Brassbell', role: 'instructor' },
  { id: 'usr_sample_pim', email: 'pim.lanternby@example.com', name: 'Pim Lanternby', role: 'instructor' },
  { id: 'usr_sample_steward_onl', email: 'steward.onl@example.com', name: 'Sample Steward (Open Note Labs)', role: 'member' },
  { id: 'usr_sample_steward_ai', email: 'steward.ai@example.com', name: 'Sample Steward (NYC Creative AI Forum)', role: 'member' },
];
for (const p of people) {
  sql.push(`DELETE FROM users WHERE email = ${q(p.email)} AND is_sample = 0 AND id NOT IN (SELECT user_id FROM instructors);`);
  insert('users', { ...p, is_sample: 1, created_at: nowIso });
}
sql.push(`INSERT INTO program_stewards (program_id, user_id) VALUES (${prog('open-note-labs')}, 'usr_sample_steward_onl');`);
sql.push(`INSERT INTO program_stewards (program_id, user_id) VALUES (${prog('nyc-creative-ai-forum')}, 'usr_sample_steward_ai');`);

const instructors = [
  {
    user_id: 'usr_sample_juniper',
    slug: 'juniper-quillfeather',
    display_name: 'Juniper Quillfeather',
    bio: 'Sample instructor. A printmaker who runs a tiny riso press out of a closet and believes every zine deserves a second print run. Teaches binding, letterpress and anything involving ink on hands.',
    links: ['https://example.com/juniper'],
  },
  {
    user_id: 'usr_sample_otto',
    slug: 'otto-brassbell',
    display_name: 'Otto Brassbell',
    bio: 'Sample instructor. Writes small programs that draw pictures, and teaches people who have never coded to make their first one. Hosts the weekly creative coding night.',
    links: ['https://example.com/otto'],
  },
  {
    user_id: 'usr_sample_pim',
    slug: 'pim-lanternby',
    display_name: 'Pim Lanternby',
    bio: 'Sample instructor. Reads too much, records the sound of radiators, and leads slow reading groups and listening walks.',
    links: [],
  },
];
for (const i of instructors) insert('instructors', { ...i, links: JSON.stringify(i.links), photo_url: null, payouts_enabled: 1, stripe_account_id: `acct_mock_${i.user_id}`, status: 'active', is_sample: 1, created_at: nowIso, updated_at: nowIso });

// ---- sample classes over the next six weeks ----
const today = localDate(now.getTime());
function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}
function nextWeekday(fromOffset: number, weekday: number): string {
  let d = addDays(today, fromOffset);
  while (new Date(`${d}T12:00:00Z`).getUTCDay() !== weekday) d = addDays(d, 1);
  return d;
}
const at = (date: string, time: string, minutes: number) => {
  const s = localToUtc(date, time);
  return { start: s, end: s + minutes * 60000 };
};

interface SampleClass {
  key: string;
  instructor: string;
  program: string;
  title: string;
  summary: string;
  description: string;
  kind: 'one_time' | 'series' | 'recurring';
  price_cents: number;
  pricing: 'per_session' | 'whole_series';
  capacity: number;
  room: string;
  level: string;
  tags: string[];
  status: string;
  occ: { start: number; end: number }[];
  schedule: unknown;
}

const bindingStart = nextWeekday(3, 3); // Wednesday
const readingStart = nextWeekday(2, 4); // Thursday
const coding = weeklyOccurrences({ weekday: 'tue', start_time: '19:00', duration_minutes: 120, starts_on: addDays(today, 1), count: 6 }, today);
const letterpress = weeklyOccurrences({ weekday: 'sat', start_time: '10:30', duration_minutes: 120, starts_on: addDays(today, 7), count: 6 }, today);
const classes: SampleClass[] = [
  {
    key: 'risograph', instructor: 'usr_sample_juniper', program: 'the-school', title: 'Risograph Zines in an Afternoon',
    summary: 'Make an eight-page zine and print it on a risograph, start to finish.',
    description: 'Sample class. We fold, draw, collage and then print a short run on the riso. No experience needed; bring anything you want to put on paper. Paper and ink included.',
    kind: 'one_time', price_cents: 4500, pricing: 'per_session', capacity: 12, room: 'll-g2', level: 'beginner', tags: ['print', 'zines'], status: 'published',
    occ: [at(nextWeekday(4, 6), '14:00', 180)], schedule: null,
  },
  {
    key: 'bookbinding', instructor: 'usr_sample_juniper', program: 'the-school', title: 'Bookbinding: Four Weeks, Four Bindings',
    summary: 'Pamphlet, Japanese stab, coptic and case binding, one a week.',
    description: 'Sample class. A four-week course; each week you leave with a finished book. Tools and materials provided. Book the whole series.',
    kind: 'series', price_cents: 16000, pricing: 'whole_series', capacity: 10, room: 'll-g1', level: 'beginner', tags: ['books', 'craft'], status: 'published',
    occ: [0, 7, 14, 21].map((n) => at(addDays(bindingStart, n), '18:30', 120)), schedule: null,
  },
  {
    key: 'coding', instructor: 'usr_sample_otto', program: 'nyc-creative-ai-forum', title: 'Creative Coding Night',
    summary: 'A weekly drop-in night for making pictures and sound with code.',
    description: 'Sample class. Bring a laptop. Beginners get a starter sketch; regulars work on their own projects. Drop in for any week.',
    kind: 'recurring', price_cents: 1500, pricing: 'per_session', capacity: 20, room: '2-room3', level: 'all', tags: ['code', 'art'], status: 'published',
    occ: coding, schedule: { weekday: 'tue', start_time: '19:00', duration_minutes: 120, count: 6 },
  },
  {
    key: 'diffusion', instructor: 'usr_sample_otto', program: 'nyc-creative-ai-forum', title: 'Diffusion Models for Artists: A Gentle Start',
    summary: 'How image models work, in plain words, and how to steer them.',
    description: 'Sample class. A two-and-a-half-hour introduction with time to try things. No maths required.',
    kind: 'one_time', price_cents: 3000, pricing: 'per_session', capacity: 30, room: '1-classroom', level: 'beginner', tags: ['ai', 'images'], status: 'published',
    occ: [at(addDays(today, 12), '18:00', 150)], schedule: null,
  },
  {
    key: 'openstudio', instructor: 'usr_sample_otto', program: 'nyc-creative-ai-forum', title: 'Open Studio: Show Your Weird Project',
    summary: 'Five-minute demos of half-finished things. Free.',
    description: 'Sample class. Sign up to demo on the night, or just come and watch. Free, but book so we know how many chairs to put out.',
    kind: 'one_time', price_cents: 0, pricing: 'per_session', capacity: 60, room: '1-auditorium', level: 'all', tags: ['demo', 'community'], status: 'published',
    occ: [at(addDays(today, 19), '19:00', 120)], schedule: null,
  },
  {
    key: 'reading', instructor: 'usr_sample_pim', program: 'open-note-labs', title: 'Reading Group: Machines and Attention',
    summary: 'Four Thursday evenings, one short reading each week.',
    description: 'Sample class. We read one short text a week and talk about it. Come to one session or all four.',
    kind: 'series', price_cents: 1000, pricing: 'per_session', capacity: 14, room: '2-room5', level: 'all', tags: ['reading', 'philosophy'], status: 'published',
    occ: [0, 7, 14, 21].map((n) => at(addDays(readingStart, n), '19:00', 90)), schedule: null,
  },
  {
    key: 'fieldrec', instructor: 'usr_sample_pim', program: 'open-note-labs', title: 'Field Recording Walk and Listening Session',
    summary: 'Record the neighbourhood, then listen back together.',
    description: 'Sample class. We walk Greenpoint with recorders (bring a phone if you have no recorder), then come back to listen. Dress for the weather.',
    kind: 'one_time', price_cents: 2000, pricing: 'per_session', capacity: 12, room: '2-room7', level: 'all', tags: ['sound', 'walk'], status: 'published',
    occ: [at(addDays(today, 9), '11:00', 150)], schedule: null,
  },
  {
    key: 'letterpress', instructor: 'usr_sample_juniper', program: 'the-school', title: 'Intro to Letterpress',
    summary: 'Set type by hand and print cards on a tabletop press.',
    description: 'Sample class, waiting for a steward to approve it. Weekly Saturday mornings; drop in to any session.',
    kind: 'recurring', price_cents: 3500, pricing: 'per_session', capacity: 8, room: 'll-g3', level: 'beginner', tags: ['print', 'type'], status: 'pending',
    occ: letterpress, schedule: { weekday: 'sat', start_time: '10:30', duration_minutes: 120, count: 6 },
  },
];

const sessionIds: Record<string, string[]> = {};
for (const c of classes) {
  const id = `cls_sample_${c.key}`;
  const schedule =
    c.schedule ??
    (c.kind === 'one_time'
      ? { start: new Date(c.occ[0].start).toISOString(), duration_minutes: (c.occ[0].end - c.occ[0].start) / 60000 }
      : { occurrences: c.occ.map((o) => ({ start: new Date(o.start).toISOString(), duration_minutes: (o.end - o.start) / 60000 })) });
  sql.push(
    `INSERT INTO classes (id, slug, instructor_id, program_id, title, summary, description, kind, price_cents, pricing, capacity, room_id, level, tags, image_url, schedule, status, submitted_at, published_at, decided_at, is_sample, created_at, updated_at)
     VALUES (${[id, `sample-${c.key}`, c.instructor].map(q).join(', ')}, ${prog(c.program)}, ${[c.title, c.summary, c.description, c.kind, c.price_cents, c.pricing, c.capacity, c.room, c.level, JSON.stringify(c.tags), null, JSON.stringify(schedule), c.status, nowIso, c.status === 'published' ? nowIso : null, c.status === 'published' ? nowIso : null, 1, nowIso, nowIso].map(q).join(', ')});`,
  );
  sessionIds[c.key] = c.occ.map((o, i) => {
    const sid = `ses_sample_${c.key}_${i + 1}`;
    insert('sessions', { id: sid, class_id: id, starts_at: new Date(o.start).toISOString(), ends_at: new Date(o.end).toISOString(), room_id: c.room, status: 'scheduled' });
    return sid;
  });
}

// ---- a few confirmed sample bookings so seats_left and rosters have something in them ----
const bookingsSeed = [
  { key: 'coding', session: 0, name: 'Sample Attendee A', email: 'attendee.a@example.com', quantity: 2, amount: 3000 },
  { key: 'coding', session: 0, name: 'Sample Attendee B', email: 'attendee.b@example.com', quantity: 1, amount: 1500 },
  { key: 'risograph', session: 0, name: 'Sample Attendee C', email: 'attendee.c@example.com', quantity: 1, amount: 4500 },
  { key: 'bookbinding', session: null, name: 'Sample Attendee D', email: 'attendee.d@example.com', quantity: 1, amount: 16000 },
  { key: 'openstudio', session: 0, name: 'Sample Attendee E', email: 'attendee.e@example.com', quantity: 3, amount: 0 },
];
bookingsSeed.forEach((b, i) => {
  insert('bookings', {
    id: `bkg_sample_${i + 1}`,
    class_id: `cls_sample_${b.key}`,
    session_id: b.session === null ? null : sessionIds[b.key][b.session],
    scope: b.session === null ? 'series' : 'session',
    email: b.email,
    name: b.name,
    quantity: b.quantity,
    amount_cents: b.amount,
    fee_cents: Math.round((b.amount * 3000) / 10000),
    fee_bps: 3000,
    status: 'confirmed',
    payment_mode: b.amount === 0 ? 'free' : 'mock',
    token_hash: createHash('sha256').update(`sample-booking-${i}`).digest('hex'),
    is_sample: 1,
    created_at: nowIso,
    confirmed_at: nowIso,
  });
});

// ---- class requests with votes ----
const requests = [
  { key: 'sourdough', topic: 'Sourdough and fermentation basics', detail: 'Something hands-on in the kitchen, maybe two sessions.', name: 'Sample Requester Ada', program: null, votes: 7, status: 'open', claimed: null },
  { key: 'localai', topic: 'Building small local AI tools', detail: 'Running models on your own laptop, no cloud.', name: 'Sample Requester Bo', program: 'nyc-creative-ai-forum', votes: 6, status: 'claimed', claimed: 'usr_sample_otto' },
  { key: 'modular', topic: 'Intro to modular synthesis', detail: '', name: 'Sample Requester Cy', program: null, votes: 5, status: 'open', claimed: null },
  { key: 'lifedrawing', topic: 'Life drawing at night', detail: 'A weekly evening session with a model.', name: 'Sample Requester Dee', program: 'the-school', votes: 4, status: 'open', claimed: null },
  { key: 'lease', topic: 'How to read a lease, for artists', detail: 'Studio leases especially.', name: 'Sample Requester Eli', program: null, votes: 3, status: 'open', claimed: null },
  { key: 'welding', topic: 'Beginner welding', detail: 'Is the loading dock usable for this?', name: 'Sample Requester Fen', program: null, votes: 2, status: 'open', claimed: null },
];
requests.forEach((r, ri) => {
  const id = `req_sample_${r.key}`;
  const created = new Date(now.getTime() - (ri + 1) * 86400000 * 2).toISOString();
  sql.push(
    `INSERT INTO class_requests (id, topic, detail, requester_email, requester_name, program_id, status, claimed_by, is_sample, created_at, updated_at) VALUES (${[id, r.topic, r.detail, `requester.${r.key}@example.com`, r.name].map(q).join(', ')}, ${r.program ? prog(r.program) : 'NULL'}, ${[r.status, r.claimed, 1, created, created].map(q).join(', ')});`,
  );
  for (let v = 0; v < r.votes; v++) {
    insert('request_votes', { request_id: id, email: v === 0 ? `requester.${r.key}@example.com` : `voter${v}.${r.key}@example.com`, name: v === 0 ? r.name : `Sample Voter ${v}`, created_at: created });
  }
});

// ---- pending applications for the review screen ----
const apps = [
  { id: 'app_sample_1', email: 'ilse.thornquist@example.com', name: 'Ilse Thornquist', program: 'open-note-labs', what: 'A four-week course on the history of note-taking, from commonplace books to wikis.', format: '4-week course', audience: 'Curious adults, no background needed', when: 'January 2027' },
  { id: 'app_sample_2', email: 'dov.marrowbone@example.com', name: 'Dov Marrowbone', program: 'the-school', what: 'Knife skills and a shared supper, in the lower-level kitchen.', format: 'one-off workshop', audience: 'Beginners', when: 'Weekday evenings' },
];
for (const a of apps) {
  sql.push(
    `INSERT INTO applications (id, email, name, program_id, bio, links, what_teach, format, audience, when_pref, status, is_sample, created_at, updated_at) VALUES (${[a.id, a.email, a.name].map(q).join(', ')}, ${prog(a.program)}, ${['Sample applicant.', '[]', a.what, a.format, a.audience, a.when, 'pending', 1, nowIso, nowIso].map(q).join(', ')});`,
  );
}

// ---- write and run ----
const outDir = join(root, '.wrangler');
if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
const file = join(outDir, 'seed.sql');
writeFileSync(file, sql.join('\n') + '\n');

function wrangler(args: string[], quiet = false) {
  const r = spawnSync('npx', ['wrangler', ...args], { cwd: root, stdio: quiet ? 'pipe' : 'inherit', shell: process.platform === 'win32', encoding: 'utf8' });
  if (r.status !== 0) {
    if (quiet) process.stderr.write(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
    process.exit(r.status ?? 1);
  }
}
// `npm run seed -- --remote --config wrangler.test.jsonc` seeds a deployed database instead of the local one.
const cfgAt = process.argv.indexOf('--config');
const where = [process.argv.includes('--remote') ? '--remote' : '--local', ...(cfgAt > 0 ? ['--config', process.argv[cfgAt + 1]!] : [])];
wrangler(['d1', 'migrations', 'apply', 'DB', ...where]);
wrangler(['d1', 'execute', 'DB', ...where, '--yes', '--file', file], true);
console.log(`\nSeeded ${classes.length} sample classes, ${instructors.length} sample instructors, ${requests.length} class requests and ${apps.length} applications (dates from ${today}).`);
