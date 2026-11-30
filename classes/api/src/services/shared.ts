// Shared queries and JSON shapes for classes, sessions, rooms and instructors.
import type { Ctx } from '../ctx.ts';
import { all, first } from '../db.ts';
import { notFound } from '../errors.ts';
import { timeFields } from '../time.ts';
import { parseJson, priceLabel } from '../util.ts';

/**
 * Seats held on session `s`: confirmed bookings plus pending bookings whose hold has not expired,
 * counting both single-session bookings and whole-series bookings of the session's class.
 * `now` and `exclude` are SQL expressions (usually numbered parameters).
 */
export function takenSql(s: string, now: string, exclude = "''"): string {
  return `(SELECT COALESCE(SUM(b.quantity), 0) FROM bookings b
    WHERE (b.session_id = ${s}.id OR (b.scope = 'series' AND b.class_id = ${s}.class_id))
      AND b.id <> ${exclude}
      AND (b.status = 'confirmed' OR (b.status = 'pending' AND b.hold_expires_at > ${now})))`;
}

/** Effective capacity of session `s` of class `c`: the class capacity, lowered by the room's capacity once an admin sets it. */
export function capSql(s: string, c: string): string {
  return `MIN(${c}.capacity, COALESCE((SELECT r.capacity FROM rooms r WHERE r.id = COALESCE(${s}.room_id, ${c}.room_id)), ${c}.capacity))`;
}

export const FLOOR_LABELS: Record<string, string> = {
  LL: 'Lower level',
  '1': 'First floor',
  '2': 'Second floor',
  R: 'Roof',
  Common: 'Common areas',
};

export interface RoomRow {
  id: string;
  name: string;
  floor_name: string;
  old_name: string | null;
  floor: string;
  sqft: number | null;
  capacity: number | null;
  bookable: number;
  sort: number;
}

export function roomOut(r: RoomRow) {
  return {
    id: r.id,
    name: r.name,
    floor_name: r.floor_name,
    old_name: r.old_name,
    floor: r.floor,
    floor_label: FLOOR_LABELS[r.floor] ?? r.floor,
    sqft: r.sqft,
    capacity: r.capacity,
    bookable: !!r.bookable,
  };
}

export function roomBrief(r: RoomRow | undefined | null) {
  if (!r) return null;
  return { id: r.id, name: r.name, floor_name: r.floor_name, floor: r.floor, floor_label: FLOOR_LABELS[r.floor] ?? r.floor };
}

export async function roomsById(ctx: Ctx): Promise<Map<string, RoomRow>> {
  const rows = await all<RoomRow>(ctx.db, 'SELECT * FROM rooms ORDER BY sort');
  return new Map(rows.map((r) => [r.id, r]));
}

export interface ClassRow {
  id: string;
  slug: string;
  instructor_id: string;
  program_id: string;
  title: string;
  summary: string;
  description: string;
  kind: 'one_time' | 'series' | 'recurring';
  price_cents: number;
  pricing: 'per_session' | 'whole_series';
  capacity: number;
  room_id: string | null;
  level: string;
  tags: string;
  image_url: string | null;
  schedule: string;
  status: string;
  decided_by: string | null;
  decision_note: string | null;
  decided_at: string | null;
  submitted_at: string | null;
  published_at: string | null;
  is_sample: number;
  created_at: string;
  updated_at: string;
  program_slug: string;
  program_name: string;
  program_fee_bps: number;
  instructor_slug: string;
  instructor_name: string;
  instructor_photo: string | null;
  instructor_is_sample: number;
}

export const CLASS_SELECT = `SELECT c.*, p.slug AS program_slug, p.name AS program_name, p.fee_bps AS program_fee_bps,
  i.slug AS instructor_slug, i.display_name AS instructor_name, i.photo_url AS instructor_photo, i.is_sample AS instructor_is_sample
  FROM classes c JOIN programs p ON p.id = c.program_id JOIN instructors i ON i.user_id = c.instructor_id`;

export async function loadClass(ctx: Ctx, id: string): Promise<ClassRow> {
  const row = await first<ClassRow>(ctx.db, `${CLASS_SELECT} WHERE c.id = ?`, id);
  if (!row) throw notFound('No such class.');
  return row;
}

export interface SessionRow {
  id: string;
  class_id: string;
  starts_at: string;
  ends_at: string;
  room_id: string | null;
  status: string;
  taken: number;
  cap: number;
}

/** Sessions (with seat counts) for a set of classes. `upcomingOnly` keeps sessions that have not started. */
export async function sessionsFor(ctx: Ctx, classIds: string[], opts: { upcomingOnly?: boolean; includeCancelled?: boolean } = {}): Promise<Map<string, SessionRow[]>> {
  const out = new Map<string, SessionRow[]>();
  if (classIds.length === 0) return out;
  const rows = await all<SessionRow>(
    ctx.db,
    `SELECT s.id, s.class_id, s.starts_at, s.ends_at, COALESCE(s.room_id, c.room_id) AS room_id, s.status,
       ${takenSql('s', '?2')} AS taken, ${capSql('s', 'c')} AS cap
     FROM sessions s JOIN classes c ON c.id = s.class_id
     WHERE s.class_id IN (SELECT value FROM json_each(?1))
       ${opts.includeCancelled ? '' : "AND s.status = 'scheduled'"}
       ${opts.upcomingOnly === false ? '' : 'AND s.starts_at > ?2'}
     ORDER BY s.starts_at`,
    JSON.stringify(classIds),
    ctx.now.toISOString(),
  );
  for (const r of rows) {
    const list = out.get(r.class_id) ?? [];
    list.push(r);
    out.set(r.class_id, list);
  }
  return out;
}

export function sessionOut(s: SessionRow, rooms: Map<string, RoomRow>) {
  return {
    id: s.id,
    ...timeFields(Date.parse(s.starts_at), Date.parse(s.ends_at)),
    status: s.status,
    room: roomBrief(rooms.get(s.room_id ?? '')),
    capacity: s.cap,
    seats_left: Math.max(0, s.cap - s.taken),
  };
}

export type BookingMode = 'session' | 'series' | 'session_or_series';

export function bookingMode(c: Pick<ClassRow, 'kind' | 'pricing'>): BookingMode {
  if (c.kind === 'series') return c.pricing === 'whole_series' ? 'series' : 'session_or_series';
  return 'session';
}

/** Card-sized class JSON used by lists. */
export function classSummary(c: ClassRow, sessions: SessionRow[], rooms: Map<string, RoomRow>, nowIso = new Date().toISOString()) {
  const mode = bookingMode(c);
  const upcoming = sessions.filter((s) => s.status === 'scheduled' && s.starts_at > nowIso);
  const next = upcoming[0];
  const seriesSeats = upcoming.length ? Math.min(...upcoming.map((s) => Math.max(0, s.cap - s.taken))) : 0;
  const seatsLeft = mode === 'series' ? seriesSeats : next ? Math.max(0, next.cap - next.taken) : 0;
  const seriesPrice = c.kind !== 'series' ? null : c.pricing === 'whole_series' ? c.price_cents : c.price_cents * upcoming.length;
  return {
    id: c.id,
    slug: c.slug,
    title: c.title,
    summary: c.summary,
    kind: c.kind,
    status: c.status,
    level: c.level,
    tags: parseJson<string[]>(c.tags, []),
    image_url: c.image_url,
    price_cents: c.price_cents,
    pricing: c.pricing,
    price_label: priceLabel(c.price_cents) + (c.price_cents > 0 ? (c.pricing === 'whole_series' ? ' for the series' : ' per session') : ''),
    is_free: c.price_cents === 0,
    currency: 'usd',
    series_price_cents: seriesPrice,
    booking_mode: mode,
    capacity: c.capacity,
    seats_left: seatsLeft,
    sold_out: upcoming.length > 0 && seatsLeft === 0,
    upcoming_session_count: upcoming.length,
    next_session: next ? sessionOut(next, rooms) : null,
    room: roomBrief(rooms.get(c.room_id ?? '')),
    program: { id: c.program_id, slug: c.program_slug, name: c.program_name },
    instructor: { slug: c.instructor_slug, display_name: c.instructor_name, photo_url: c.instructor_photo },
    is_sample: !!c.is_sample,
  };
}

export interface InstructorPublicRow {
  user_id: string;
  slug: string;
  display_name: string;
  bio: string;
  photo_url: string | null;
  links: string;
  is_sample: number;
}

export function instructorOut(i: InstructorPublicRow, extra: Record<string, unknown> = {}) {
  return {
    slug: i.slug,
    display_name: i.display_name,
    bio: i.bio,
    photo_url: i.photo_url,
    links: parseJson<string[]>(i.links, []),
    is_sample: !!i.is_sample,
    ...extra,
  };
}

/** Accepts a program id or slug. */
export async function findProgram(ctx: Ctx, idOrSlug: string) {
  return first<{ id: string; slug: string; name: string; fee_bps: number; blurb: string; luma_url: string | null; is_sample: number }>(
    ctx.db,
    'SELECT * FROM programs WHERE id = ?1 OR slug = ?1',
    idOrSlug,
  );
}
