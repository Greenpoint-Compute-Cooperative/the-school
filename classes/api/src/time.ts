// Time helpers. Everything is stored in UTC; the building runs on New York time.
import { ApiError } from './errors.ts';

export const TZ = 'America/New_York';
export const MAX_OCCURRENCES = 26;

const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function zonedParts(ms: number): ZonedParts {
  const out: Record<string, number> = {};
  for (const p of partsFmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

/** New York's offset from UTC in minutes at the given instant (e.g. -300 for EST, -240 for EDT). */
export function tzOffsetMinutes(ms: number): number {
  const whole = Math.floor(ms / 1000) * 1000;
  const p = zonedParts(whole);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - whole) / 60000);
}

/**
 * Convert a New York wall-clock time to a UTC instant.
 * Ambiguous times (the repeated hour in November) resolve to the first (daylight) occurrence.
 * Times that do not exist (the skipped hour in March) move forward by the gap.
 */
export function localToUtc(date: string, time: string): number {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) throw new ApiError(400, 'invalid_time', `Expected YYYY-MM-DD and HH:MM, got "${date}" "${time}".`);
  const [y, mo, d] = [Number(dm[1]), Number(dm[2]), Number(dm[3])];
  const [h, mi] = [Number(tm[1]), Number(tm[2])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) {
    throw new ApiError(400, 'invalid_time', `Not a valid date/time: ${date} ${time}.`);
  }
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(naive);
  if (check.getUTCDate() !== d || check.getUTCMonth() !== mo - 1) {
    throw new ApiError(400, 'invalid_time', `Not a valid date: ${date}.`);
  }
  const off1 = tzOffsetMinutes(naive);
  let utc = naive - off1 * 60000;
  const off2 = tzOffsetMinutes(utc);
  if (off2 !== off1) {
    utc = naive - off2 * 60000;
    const off3 = tzOffsetMinutes(utc);
    if (off3 !== off2) utc = naive - off1 * 60000; // in the spring gap
  }
  return utc;
}

/** Parse "2026-12-05T19:00" as New York local time, or an ISO string with Z / offset as an absolute instant. */
export function parseWhen(value: string, field = 'start'): number {
  const v = value.trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(v)) {
    const ms = Date.parse(v);
    if (Number.isNaN(ms)) throw new ApiError(400, 'invalid_time', `${field}: not a valid ISO time.`);
    return ms;
  }
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::00)?$/.exec(v);
  if (!m) throw new ApiError(400, 'invalid_time', `${field}: expected New York local "YYYY-MM-DDTHH:MM" or an ISO time with offset.`);
  return localToUtc(m[1], m[2]);
}

export function isoUtc(ms: number): string {
  return new Date(ms).toISOString();
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** "2026-03-10T19:00:00-04:00" */
export function localIso(ms: number): string {
  const p = zonedParts(ms);
  const off = tzOffsetMinutes(ms);
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

export function localDate(ms: number): string {
  const p = zonedParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });
const zoneFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'short', hour: 'numeric' });

function clock(ms: number): { text: string; ampm: string } {
  const p = zonedParts(ms);
  const ampm = p.hour < 12 ? 'AM' : 'PM';
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return { text: p.minute === 0 ? `${h12}` : `${h12}:${pad(p.minute)}`, ampm };
}

export function zoneAbbr(ms: number): string {
  const z = zoneFmt.formatToParts(new Date(ms)).find((x) => x.type === 'timeZoneName');
  return z ? z.value : 'ET';
}

/** "Tue, Mar 10, 7 – 9 PM EDT" or "Sat, Nov 7, 11:30 AM – 1 PM EST" */
export function localLabel(startMs: number, endMs?: number): string {
  const day = dayFmt.format(new Date(startMs));
  const a = clock(startMs);
  const zone = zoneAbbr(startMs);
  if (endMs === undefined) return `${day}, ${a.text} ${a.ampm} ${zone}`;
  const b = clock(endMs);
  const sameDay = localDate(startMs) === localDate(endMs);
  if (!sameDay) return `${day}, ${a.text} ${a.ampm} – ${dayFmt.format(new Date(endMs))}, ${b.text} ${b.ampm} ${zone}`;
  if (a.ampm === b.ampm) return `${day}, ${a.text} – ${b.text} ${b.ampm} ${zone}`;
  return `${day}, ${a.text} ${a.ampm} – ${b.text} ${b.ampm} ${zone}`;
}

export function timeFields(startMs: number, endMs: number) {
  return {
    starts_at: isoUtc(startMs),
    ends_at: isoUtc(endMs),
    starts_local: localIso(startMs),
    ends_local: localIso(endMs),
    local: localLabel(startMs, endMs),
  };
}

// ---- schedules ----

export interface Occurrence {
  start: number;
  end: number;
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function parseWeekday(v: unknown): number {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6) return v;
  if (typeof v === 'string') {
    const i = WEEKDAYS.indexOf(v.trim().slice(0, 3).toLowerCase());
    if (i >= 0) return i;
  }
  throw new ApiError(400, 'invalid_schedule', 'weekday must be 0-6 (0 = Sunday) or a day name like "tue".');
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function duration(v: unknown, field = 'duration_minutes'): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 15 || n > 720) {
    throw new ApiError(400, 'invalid_schedule', `${field} must be a whole number of minutes between 15 and 720.`);
  }
  return n;
}

export interface RecurrenceInput {
  weekday: unknown;
  start_time: unknown;
  duration_minutes: unknown;
  starts_on?: unknown;
  count?: unknown;
  until?: unknown;
}

/** Weekly occurrences on a New York weekday and wall-clock time, DST-correct. */
export function weeklyOccurrences(input: RecurrenceInput, todayLocal: string): Occurrence[] {
  const weekday = parseWeekday(input.weekday);
  const startTime = typeof input.start_time === 'string' ? input.start_time.trim() : '';
  if (!/^\d{2}:\d{2}$/.test(startTime)) throw new ApiError(400, 'invalid_schedule', 'start_time must be "HH:MM" (24-hour, New York time).');
  const mins = duration(input.duration_minutes);
  const startsOn = input.starts_on === undefined || input.starts_on === null || input.starts_on === '' ? todayLocal : String(input.starts_on);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startsOn)) throw new ApiError(400, 'invalid_schedule', 'starts_on must be "YYYY-MM-DD".');
  const hasCount = input.count !== undefined && input.count !== null && input.count !== '';
  const hasUntil = input.until !== undefined && input.until !== null && input.until !== '';
  if (hasCount === hasUntil) throw new ApiError(400, 'invalid_schedule', 'Give either count or until (an end date), not both.');
  let first = startsOn;
  while (weekdayOf(first) !== weekday) first = addDays(first, 1);
  const dates: string[] = [];
  if (hasCount) {
    const count = Number(input.count);
    if (!Number.isInteger(count) || count < 1) throw new ApiError(400, 'invalid_schedule', 'count must be a positive whole number.');
    if (count > MAX_OCCURRENCES) throw new ApiError(400, 'too_many_sessions', `A recurring class can have at most ${MAX_OCCURRENCES} sessions.`);
    for (let i = 0; i < count; i++) dates.push(addDays(first, 7 * i));
  } else {
    const until = String(input.until);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new ApiError(400, 'invalid_schedule', 'until must be "YYYY-MM-DD".');
    for (let dte = first; dte <= until; dte = addDays(dte, 7)) {
      dates.push(dte);
      if (dates.length > MAX_OCCURRENCES) throw new ApiError(400, 'too_many_sessions', `That end date gives more than ${MAX_OCCURRENCES} sessions.`);
    }
    if (dates.length === 0) throw new ApiError(400, 'invalid_schedule', 'No sessions fall between starts_on and until.');
  }
  return dates.map((dte) => {
    const start = localToUtc(dte, startTime);
    return { start, end: start + mins * 60000 };
  });
}

export type ClassKind = 'one_time' | 'series' | 'recurring';

/** Validate a schedule object for a class kind and return its sessions plus a normalized copy to store. */
export function buildSchedule(kind: ClassKind, schedule: unknown, nowMs: number): { occurrences: Occurrence[]; normalized: Record<string, unknown> } {
  if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) {
    throw new ApiError(400, 'invalid_schedule', 'schedule is required (an object; see the README for its shape).');
  }
  const s = schedule as Record<string, unknown>;
  let occ: Occurrence[];
  let normalized: Record<string, unknown>;
  if (kind === 'one_time') {
    if (typeof s.start !== 'string') throw new ApiError(400, 'invalid_schedule', 'schedule.start is required, e.g. "2026-12-05T19:00" (New York time).');
    const start = parseWhen(s.start, 'schedule.start');
    const mins = duration(s.duration_minutes, 'schedule.duration_minutes');
    occ = [{ start, end: start + mins * 60000 }];
    normalized = { start: localIso(start), duration_minutes: mins };
  } else if (kind === 'series') {
    const list = s.occurrences ?? s.dates;
    if (!Array.isArray(list) || list.length < 2) throw new ApiError(400, 'invalid_schedule', 'schedule.occurrences must list at least 2 dates for a series.');
    if (list.length > MAX_OCCURRENCES) throw new ApiError(400, 'too_many_sessions', `A series can have at most ${MAX_OCCURRENCES} sessions.`);
    occ = list.map((item, i) => {
      const o = (typeof item === 'string' ? { start: item } : item) as Record<string, unknown>;
      if (!o || typeof o.start !== 'string') throw new ApiError(400, 'invalid_schedule', `schedule.occurrences[${i}].start is required.`);
      const start = parseWhen(o.start, `schedule.occurrences[${i}].start`);
      const mins = duration(o.duration_minutes ?? s.duration_minutes, `schedule.occurrences[${i}].duration_minutes`);
      return { start, end: start + mins * 60000 };
    });
    occ.sort((a, b) => a.start - b.start);
    normalized = { occurrences: occ.map((o) => ({ start: localIso(o.start), duration_minutes: (o.end - o.start) / 60000 })) };
  } else if (kind === 'recurring') {
    const today = localDate(nowMs);
    occ = weeklyOccurrences(s as unknown as RecurrenceInput, today);
    normalized = {
      weekday: WEEKDAYS[parseWeekday(s.weekday)],
      start_time: s.start_time,
      duration_minutes: Number(s.duration_minutes),
      starts_on: s.starts_on ?? today,
      ...(s.count !== undefined && s.count !== null && s.count !== '' ? { count: Number(s.count) } : { until: s.until }),
    };
  } else {
    throw new ApiError(400, 'invalid_kind', 'kind must be one_time, series or recurring.');
  }
  for (let i = 1; i < occ.length; i++) {
    if (occ[i].start < occ[i - 1].end) throw new ApiError(400, 'invalid_schedule', 'Two sessions of this class overlap each other.');
  }
  const horizon = nowMs + 550 * 86400000;
  for (const o of occ) {
    if (o.start <= nowMs) throw new ApiError(400, 'session_in_past', `A session starts in the past (${localLabel(o.start)}).`);
    if (o.start > horizon) throw new ApiError(400, 'invalid_schedule', 'Sessions must be within the next 18 months.');
  }
  return { occurrences: occ, normalized };
}
