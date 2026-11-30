// Public read side: programs, rooms, availability, instructors, classes, sessions, calendar.
import { canManageProgram } from '../auth.ts';
import type { Ctx } from '../ctx.ts';
import { all, first } from '../db.ts';
import { badRequest, notFound } from '../errors.ts';
import { isoUtc, timeFields } from '../time.ts';
import { bool, parseJson } from '../util.ts';
import type { ClassRow, InstructorPublicRow, RoomRow } from './shared.ts';
import { bookingMode, CLASS_SELECT, classSummary, findProgram, instructorOut, roomOut, roomsById, sessionOut, sessionsFor } from './shared.ts';

const DAY = 86400000;

function range(ctx: Ctx, from: unknown, to: unknown, defDays: number, maxDays: number): { from: string; to: string } {
  const f = from ? Date.parse(String(from)) : ctx.now.getTime();
  if (Number.isNaN(f)) throw badRequest('invalid_time', 'from must be an ISO date or time.');
  const t = to ? Date.parse(String(to)) : f + defDays * DAY;
  if (Number.isNaN(t)) throw badRequest('invalid_time', 'to must be an ISO date or time.');
  if (t <= f) throw badRequest('invalid_range', 'to must be after from.');
  if (t - f > maxDays * DAY) throw badRequest('invalid_range', `The range can be at most ${maxDays} days.`);
  return { from: isoUtc(f), to: isoUtc(t) };
}

export async function listPrograms(ctx: Ctx) {
  const rows = await all(
    ctx.db,
    `SELECT p.*, (SELECT COUNT(*) FROM classes c WHERE c.program_id = p.id AND c.status = 'published'
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.class_id = c.id AND s.status = 'scheduled' AND s.starts_at > ?)) AS class_count
     FROM programs p ORDER BY CASE WHEN p.slug = 'the-school' THEN 1 ELSE 0 END, p.name`,
    ctx.now.toISOString(),
  );
  return rows.map((p) => ({
    id: p.id,
    slug: p.slug,
    name: p.name,
    blurb: p.blurb,
    led_by: p.led_by,
    covers: parseJson<string[]>(p.covers, []),
    fee_bps: p.fee_bps,
    luma_url: p.luma_url,
    class_count: p.class_count,
    is_sample: !!p.is_sample,
  }));
}

export async function listRooms(ctx: Ctx) {
  const rooms = await all<RoomRow>(ctx.db, 'SELECT * FROM rooms ORDER BY sort');
  return rooms.map(roomOut);
}

/** Busy times for a room: published sessions (plus pending ones for stewards/admins when asked). */
export async function roomAvailability(ctx: Ctx, roomId: string, q: { from?: unknown; to?: unknown; include_pending?: unknown }) {
  const room = await first<RoomRow>(ctx.db, 'SELECT * FROM rooms WHERE id = ?', roomId);
  if (!room) throw notFound('No such room.');
  const r = range(ctx, q.from, q.to, 14, 92);
  let statuses = ["'published'"];
  if (bool(q.include_pending) && ctx.user) {
    const managed = ctx.user.role === 'admin' || (await first(ctx.db, 'SELECT 1 AS ok FROM program_stewards WHERE user_id = ?', ctx.user.id));
    if (managed) statuses = ["'published'", "'pending'"];
  }
  const rows = await all(
    ctx.db,
    `SELECT s.id, s.starts_at, s.ends_at, c.slug, c.title, c.status
     FROM sessions s JOIN classes c ON c.id = s.class_id
     WHERE COALESCE(s.room_id, c.room_id) = ?1 AND s.status = 'scheduled' AND c.status IN (${statuses.join(',')})
       AND s.starts_at < ?3 AND s.ends_at > ?2
     ORDER BY s.starts_at`,
    roomId,
    r.from,
    r.to,
  );
  return {
    room: roomOut(room),
    from: r.from,
    to: r.to,
    note: 'Busy times are class sessions booked through this site. Other events in the building are not included yet.',
    busy: rows.map((x) => ({
      session_id: x.id,
      ...timeFields(Date.parse(x.starts_at), Date.parse(x.ends_at)),
      class: { slug: x.slug, title: x.title, status: x.status },
    })),
  };
}

async function instructorPrograms(ctx: Ctx, userIds: string[]): Promise<Map<string, { slug: string; name: string }[]>> {
  const rows = await all<{ instructor_id: string; slug: string; name: string }>(
    ctx.db,
    `SELECT DISTINCT c.instructor_id, p.slug, p.name FROM classes c JOIN programs p ON p.id = c.program_id
     WHERE c.status = 'published' AND c.instructor_id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(userIds),
  );
  const m = new Map<string, { slug: string; name: string }[]>();
  for (const r of rows) m.set(r.instructor_id, [...(m.get(r.instructor_id) ?? []), { slug: r.slug, name: r.name }]);
  return m;
}

export async function listInstructors(ctx: Ctx) {
  const rows = await all<InstructorPublicRow & { class_count: number }>(
    ctx.db,
    `SELECT i.user_id, i.slug, i.display_name, i.bio, i.photo_url, i.links, i.is_sample,
       (SELECT COUNT(*) FROM classes c WHERE c.instructor_id = i.user_id AND c.status = 'published'
          AND EXISTS (SELECT 1 FROM sessions s WHERE s.class_id = c.id AND s.status = 'scheduled' AND s.starts_at > ?)) AS class_count
     FROM instructors i WHERE i.status = 'active' ORDER BY i.display_name`,
    ctx.now.toISOString(),
  );
  const progs = await instructorPrograms(ctx, rows.map((r) => r.user_id));
  return rows.map((r) => instructorOut(r, { class_count: r.class_count, programs: progs.get(r.user_id) ?? [] }));
}

export async function getInstructor(ctx: Ctx, slug: string) {
  const row = await first<InstructorPublicRow>(
    ctx.db,
    "SELECT user_id, slug, display_name, bio, photo_url, links, is_sample FROM instructors WHERE slug = ? AND status = 'active'",
    slug,
  );
  if (!row) throw notFound('No such instructor.');
  const classes = await listClasses(ctx, { instructor: slug });
  const progs = await instructorPrograms(ctx, [row.user_id]);
  return instructorOut(row, { class_count: classes.length, programs: progs.get(row.user_id) ?? [], classes });
}

export interface ClassFilters {
  program?: unknown;
  room?: unknown;
  instructor?: unknown;
  q?: unknown;
  from?: unknown;
  to?: unknown;
  free?: unknown;
  limit?: unknown;
}

export async function listClasses(ctx: Ctx, f: ClassFilters) {
  const where = ["c.status = 'published'"];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `?${params.length}`;
  };
  const now = p(ctx.now.toISOString());
  if (f.program) where.push(`(p.slug = ${p(String(f.program))} OR p.id = ?${params.length})`);
  if (f.room) where.push(`c.room_id = ${p(String(f.room))}`);
  if (f.instructor) where.push(`i.slug = ${p(String(f.instructor))}`);
  if (f.free !== undefined && f.free !== '') where.push(bool(f.free) ? 'c.price_cents = 0' : 'c.price_cents > 0');
  if (f.q) {
    const term = String(f.q).trim().slice(0, 100).replace(/[\\%_]/g, (m) => `\\${m}`);
    const like = p(`%${term}%`);
    where.push(
      `(c.title LIKE ${like} ESCAPE '\\' OR c.summary LIKE ${like} ESCAPE '\\' OR c.description LIKE ${like} ESCAPE '\\' OR c.tags LIKE ${like} ESCAPE '\\' OR i.display_name LIKE ${like} ESCAPE '\\' OR p.name LIKE ${like} ESCAPE '\\')`,
    );
  }
  if (f.from || f.to) {
    const r = range(ctx, f.from, f.to, 60, 400);
    where.push(`EXISTS (SELECT 1 FROM sessions s WHERE s.class_id = c.id AND s.status = 'scheduled' AND s.starts_at > ${now} AND s.starts_at >= ${p(r.from)} AND s.starts_at < ${p(r.to)})`);
  } else {
    where.push(`EXISTS (SELECT 1 FROM sessions s WHERE s.class_id = c.id AND s.status = 'scheduled' AND s.starts_at > ${now})`);
  }
  const limit = Math.min(Math.max(Number(f.limit) || 200, 1), 500);
  const rows = await all<ClassRow>(ctx.db, `${CLASS_SELECT} WHERE ${where.join(' AND ')} LIMIT ${limit}`, ...params);
  const [sessions, rooms] = await Promise.all([sessionsFor(ctx, rows.map((r) => r.id)), roomsById(ctx)]);
  const nowIso = ctx.now.toISOString();
  const list = rows.map((r) => classSummary(r, sessions.get(r.id) ?? [], rooms, nowIso));
  list.sort((a, b) => (a.next_session?.starts_at ?? '9').localeCompare(b.next_session?.starts_at ?? '9'));
  return list;
}

async function canSeeUnpublished(ctx: Ctx, c: ClassRow): Promise<boolean> {
  if (!ctx.user) return false;
  if (ctx.user.id === c.instructor_id) return true;
  return canManageProgram(ctx, c.program_id);
}

/** Full class page. Unpublished classes are visible only to their instructor, program stewards and admins. */
export async function getClass(ctx: Ctx, slug: string) {
  const c = await first<ClassRow>(ctx.db, `${CLASS_SELECT} WHERE c.slug = ?1 OR c.id = ?1`, slug);
  if (!c || (c.status !== 'published' && !(await canSeeUnpublished(ctx, c)))) throw notFound('No such class.');
  const [sessions, rooms, ins] = await Promise.all([
    sessionsFor(ctx, [c.id]),
    roomsById(ctx),
    first<InstructorPublicRow>(ctx.db, 'SELECT user_id, slug, display_name, bio, photo_url, links, is_sample FROM instructors WHERE user_id = ?', c.instructor_id),
  ]);
  const past = await first<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM sessions WHERE class_id = ? AND status = 'scheduled' AND starts_at <= ?", c.id, ctx.now.toISOString());
  const program = await findProgram(ctx, c.program_id);
  const list = sessions.get(c.id) ?? [];
  const summary = classSummary(c, list, rooms, ctx.now.toISOString());
  return {
    ...summary,
    description: c.description,
    sessions: list.map((s) => sessionOut(s, rooms)),
    past_session_count: past?.n ?? 0,
    instructor: ins ? instructorOut(ins) : summary.instructor,
    program: program ? { id: program.id, slug: program.slug, name: program.name, blurb: program.blurb, luma_url: program.luma_url } : summary.program,
    booking: {
      mode: bookingMode(c),
      unit_price_cents: c.pricing === 'per_session' ? c.price_cents : null,
      series_price_cents: summary.series_price_cents,
      max_quantity: 10,
      hold_minutes: 30,
    },
    ...(c.status !== 'published' ? { decision_note: c.decision_note } : {}),
  };
}

export interface SessionFilters {
  from?: unknown;
  to?: unknown;
  room?: unknown;
  program?: unknown;
}

/** Calendar feed: every scheduled session of a published class in the range. */
export async function listSessions(ctx: Ctx, f: SessionFilters) {
  const r = range(ctx, f.from, f.to, 60, 400);
  const params: unknown[] = [r.from, r.to, ctx.now.toISOString()];
  let extra = '';
  if (f.room) {
    params.push(String(f.room));
    extra += ` AND COALESCE(s.room_id, c.room_id) = ?${params.length}`;
  }
  if (f.program) {
    params.push(String(f.program));
    extra += ` AND (p.slug = ?${params.length} OR p.id = ?${params.length})`;
  }
  const rows = await all(
    ctx.db,
    `SELECT s.id, s.class_id, s.starts_at, s.ends_at, COALESCE(s.room_id, c.room_id) AS room_id, s.status,
       (SELECT COALESCE(SUM(b.quantity), 0) FROM bookings b WHERE (b.session_id = s.id OR (b.scope = 'series' AND b.class_id = s.class_id))
          AND (b.status = 'confirmed' OR (b.status = 'pending' AND b.hold_expires_at > ?3))) AS taken,
       MIN(c.capacity, COALESCE((SELECT rr.capacity FROM rooms rr WHERE rr.id = COALESCE(s.room_id, c.room_id)), c.capacity)) AS cap,
       c.slug, c.title, c.summary, c.kind, c.price_cents, c.pricing, c.is_sample, c.image_url,
       p.slug AS program_slug, p.name AS program_name, i.slug AS instructor_slug, i.display_name AS instructor_name
     FROM sessions s JOIN classes c ON c.id = s.class_id JOIN programs p ON p.id = c.program_id JOIN instructors i ON i.user_id = c.instructor_id
     WHERE c.status = 'published' AND s.status = 'scheduled' AND s.starts_at >= ?1 AND s.starts_at < ?2 ${extra}
     ORDER BY s.starts_at LIMIT 2000`,
    ...params,
  );
  const rooms = await roomsById(ctx);
  return {
    from: r.from,
    to: r.to,
    sessions: rows.map((x) => ({
      ...sessionOut(x as never, rooms),
      bookable: x.starts_at > ctx.now.toISOString(),
      class: {
        id: x.class_id,
        slug: x.slug,
        title: x.title,
        summary: x.summary,
        kind: x.kind,
        price_cents: x.price_cents,
        pricing: x.pricing,
        image_url: x.image_url,
        is_sample: !!x.is_sample,
        program: { slug: x.program_slug, name: x.program_name },
        instructor: { slug: x.instructor_slug, display_name: x.instructor_name },
      },
    })),
  };
}

// ---- iCalendar ----

function icsEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function icsFold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let curLen = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (curLen + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      curLen = 0;
    }
    cur += ch;
    curLen += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const icsTime = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export async function calendarIcs(ctx: Ctx, f: SessionFilters): Promise<string> {
  const feed = await listSessions(ctx, f);
  const stamp = icsTime(ctx.now.toISOString());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//The School//Classes//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Classes at The School',
    'X-WR-TIMEZONE:America/New_York',
  ];
  for (const s of feed.sessions) {
    const where = s.room ? `${s.room.name} (${s.room.floor_name}), The School, 29 Nassau Ave, Brooklyn, NY 11222` : 'The School, 29 Nassau Ave, Brooklyn, NY 11222';
    const url = `${ctx.origin}/classes/${s.class.slug}/`;
    lines.push(
      'BEGIN:VEVENT',
      `UID:${s.id}@theschool.nyc`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${icsTime(s.starts_at)}`,
      `DTEND:${icsTime(s.ends_at)}`,
      `SUMMARY:${icsEscape(s.class.title + (s.class.is_sample ? ' (sample)' : ''))}`,
      `DESCRIPTION:${icsEscape(`${s.class.summary}\n\nWith ${s.class.instructor.display_name} Â· ${s.class.program.name}\n${url}`)}`,
      `LOCATION:${icsEscape(where)}`,
      `URL:${url}`,
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}

