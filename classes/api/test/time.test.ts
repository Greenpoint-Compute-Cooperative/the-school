import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSchedule, localIso, localLabel, localToUtc, weeklyOccurrences } from '../src/time.ts';

describe('New York time and recurrence', () => {
  it('converts wall-clock times on both sides of the March 2026 change (Mar 8)', () => {
    assert.equal(new Date(localToUtc('2026-03-07', '19:00')).toISOString(), '2026-03-08T00:00:00.000Z'); // EST, UTC-5
    assert.equal(new Date(localToUtc('2026-03-08', '19:00')).toISOString(), '2026-03-08T23:00:00.000Z'); // EDT, UTC-4
  });

  it('weekly 7 PM Tuesdays stay at 7 PM local across the March change', () => {
    const occ = weeklyOccurrences({ weekday: 'tue', start_time: '19:00', duration_minutes: 90, starts_on: '2026-02-24', count: 4 }, '2026-01-01');
    assert.deepEqual(
      occ.map((o) => new Date(o.start).toISOString()),
      ['2026-02-25T00:00:00.000Z', '2026-03-04T00:00:00.000Z', '2026-03-10T23:00:00.000Z', '2026-03-17T23:00:00.000Z'],
    );
    assert.deepEqual(occ.map((o) => localIso(o.start).slice(11)), ['19:00:00-05:00', '19:00:00-05:00', '19:00:00-04:00', '19:00:00-04:00']);
    assert.ok(occ.every((o) => o.end - o.start === 90 * 60000));
  });

  it('weekly 7 PM Tuesdays stay at 7 PM local across the November change (Nov 1)', () => {
    const occ = weeklyOccurrences({ weekday: 2, start_time: '19:00', duration_minutes: 60, starts_on: '2026-10-20', until: '2026-11-10' }, '2026-01-01');
    assert.deepEqual(
      occ.map((o) => new Date(o.start).toISOString()),
      ['2026-10-20T23:00:00.000Z', '2026-10-27T23:00:00.000Z', '2026-11-04T00:00:00.000Z', '2026-11-11T00:00:00.000Z'],
    );
    assert.equal(localLabel(occ[1].start, occ[1].end), 'Tue, Oct 27, 7 – 8 PM EDT');
    assert.equal(localLabel(occ[2].start, occ[2].end), 'Tue, Nov 3, 7 – 8 PM EST');
  });

  it('handles the skipped and repeated hours', () => {
    // 2:30 AM on Mar 8 2026 does not exist: moves forward to 3:30 AM EDT
    assert.equal(new Date(localToUtc('2026-03-08', '02:30')).toISOString(), '2026-03-08T07:30:00.000Z');
    // 1:30 AM on Nov 1 2026 happens twice: the first (EDT) is used
    assert.equal(new Date(localToUtc('2026-11-01', '01:30')).toISOString(), '2026-11-01T05:30:00.000Z');
  });

  it('a Sunday class right on the change days keeps its local time', () => {
    const occ = weeklyOccurrences({ weekday: 'sun', start_time: '10:00', duration_minutes: 60, starts_on: '2026-10-25', count: 2 }, '2026-01-01');
    assert.deepEqual(occ.map((o) => localIso(o.start)), ['2026-10-25T10:00:00-04:00', '2026-11-01T10:00:00-05:00']);
  });

  it('caps recurrence at 26 sessions', () => {
    assert.throws(() => weeklyOccurrences({ weekday: 'mon', start_time: '18:00', duration_minutes: 60, starts_on: '2027-01-04', count: 27 }, '2027-01-01'), /at most 26/);
    assert.throws(() => weeklyOccurrences({ weekday: 'mon', start_time: '18:00', duration_minutes: 60, starts_on: '2027-01-04', until: '2027-12-31' }, '2027-01-01'), /more than 26/);
    assert.equal(weeklyOccurrences({ weekday: 'mon', start_time: '18:00', duration_minutes: 60, starts_on: '2027-01-04', count: 26 }, '2027-01-01').length, 26);
    assert.throws(() => weeklyOccurrences({ weekday: 'mon', start_time: '18:00', duration_minutes: 60, starts_on: '2027-01-04', count: 3, until: '2027-02-01' }, '2027-01-01'), /either count or until/);
  });

  it('builds one-time and series schedules from New York local times', () => {
    const now = Date.parse('2026-06-01T00:00:00Z');
    const one = buildSchedule('one_time', { start: '2026-07-04T18:00', duration_minutes: 120 }, now);
    assert.equal(new Date(one.occurrences[0].start).toISOString(), '2026-07-04T22:00:00.000Z');
    const series = buildSchedule('series', { duration_minutes: 60, occurrences: ['2026-12-01T19:00', { start: '2026-10-27T19:00' }] }, now);
    assert.deepEqual(series.occurrences.map((o) => new Date(o.start).toISOString()), ['2026-10-27T23:00:00.000Z', '2026-12-02T00:00:00.000Z']);
    assert.throws(() => buildSchedule('one_time', { start: '2026-05-01T18:00', duration_minutes: 60 }, now), /past/);
    assert.throws(() => buildSchedule('series', { duration_minutes: 90, occurrences: ['2026-12-01T19:00', '2026-12-01T20:00'] }, now), /overlap/);
  });
});
