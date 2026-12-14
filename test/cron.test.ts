import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextCronRun, parseCron } from '../src/schedule/cron.ts';

const at = (iso: string) => new Date(iso);
const next = (expression: string, from: string, zone = 'UTC') => {
  const run = nextCronRun(parseCron(expression), at(from), zone);
  return run?.toISOString() ?? null;
};

test('a cron expression parses lists, ranges, steps, names and the macros', () => {
  assert.deepEqual(parseCron('0,30 8-10 */10 jan-mar mon-fri').minutes, [0, 30]);
  assert.deepEqual(parseCron('0,30 8-10 */10 jan-mar mon-fri').hours, [8, 9, 10]);
  assert.deepEqual(parseCron('0 0 1-31/10 * *').daysOfMonth, [1, 11, 21, 31]);
  assert.deepEqual(parseCron('0 0 * jan,dec *').months, [1, 12]);
  assert.deepEqual(parseCron('0 0 * * mon-fri').daysOfWeek, [1, 2, 3, 4, 5]);
  assert.deepEqual(parseCron('@daily'), parseCron('0 0 * * *'));
  assert.deepEqual(parseCron('@weekly'), parseCron('0 0 * * 0'));
});

test('Sunday is 0 or 7, and both name the same day', () => {
  assert.deepEqual(parseCron('0 0 * * 7').daysOfWeek, [0]);
  assert.deepEqual(parseCron('0 0 * * sun').daysOfWeek, [0]);
});

test('a malformed expression is refused with a message that names the field', () => {
  assert.throws(() => parseCron('0 0 * *'), {
    message: 'cron expression needs five fields: minute hour day-of-month month day-of-week',
  });
  assert.throws(() => parseCron('60 0 * * *'), { message: 'cron minute "60" must be between 0 and 59' });
  assert.throws(() => parseCron('0 0 * * 8'), { message: 'cron day of week "8" must be between 0 and 7' });
  assert.throws(() => parseCron('5-2 0 * * *'), { message: 'cron minute "5-2" must be between 0 and 59' });
  assert.throws(() => parseCron('*/0 0 * * *'), { message: 'cron minute step "0" must be a positive whole number' });
  assert.throws(() => parseCron('0 0 * foo *'), { message: 'cron month "foo" is not a number or a name' });
  assert.throws(() => parseCron('0 0 * * *'.repeat(20)), { message: 'cron expression is longer than 100 characters' });
});

test('the next run is strictly after the given time, on the minute', () => {
  assert.equal(next('*/15 * * * *', '2026-12-14T10:07:00Z'), '2026-12-14T10:15:00.000Z');
  assert.equal(next('*/15 * * * *', '2026-12-14T10:15:00Z'), '2026-12-14T10:30:00.000Z');
  assert.equal(next('*/15 * * * *', '2026-12-14T10:15:30Z'), '2026-12-14T10:30:00.000Z');
});

test('day of month and day of week match as either when both are restricted, and as both otherwise', () => {
  // 2026-12-13 is a Sunday; the 13th and every Friday match with both fields restricted.
  assert.equal(next('0 0 13 * 5', '2026-12-01T00:00:00Z'), '2026-12-04T00:00:00.000Z');
  assert.equal(next('0 0 * * 5', '2026-12-01T00:00:00Z'), '2026-12-04T00:00:00.000Z');
  assert.equal(next('0 0 13 * *', '2026-12-14T00:00:00Z'), '2027-01-13T00:00:00.000Z');
});

test('a leap day is found across the Gregorian cycle', () => {
  assert.equal(next('0 0 29 2 *', '2015-01-01T00:00:00Z'), '2016-02-29T00:00:00.000Z');
  // 29 February 2016 was a Monday; with both day fields set the classic rule is "either", so 2 February 2015 (a Monday) comes first.
  assert.equal(next('0 0 29 2 1', '2015-01-01T00:00:00Z'), '2015-02-02T00:00:00.000Z');
});

test('an expression that never matches gives no run', () => {
  assert.equal(next('0 0 31 2 *', '2026-12-14T00:00:00Z'), null);
});

test('a time in Europe/Berlin is converted to UTC with the offset of that day', () => {
  // Winter: 08:00 in Berlin is 07:00 UTC. Summer: 08:00 in Berlin is 06:00 UTC.
  assert.equal(next('0 8 * * *', '2026-12-14T00:00:00Z', 'Europe/Berlin'), '2026-12-14T07:00:00.000Z');
  assert.equal(next('0 8 * * *', '2027-06-14T00:00:00Z', 'Europe/Berlin'), '2027-06-14T06:00:00.000Z');
});

test('a local time skipped by the spring change never fires; the next day does', () => {
  // 2027-03-28 02:00 becomes 03:00 in Berlin, so 02:30 does not exist that day.
  assert.equal(next('30 2 * * *', '2027-03-28T00:00:00Z', 'Europe/Berlin'), '2027-03-29T00:30:00.000Z');
});

test('a local time repeated by the autumn change fires once, at its first occurrence', () => {
  // 2027-10-31: 02:30 happens twice in Berlin; the first (CEST, 00:30 UTC) counts, the second does not.
  assert.equal(next('30 2 * * *', '2027-10-30T12:00:00Z', 'Europe/Berlin'), '2027-10-31T00:30:00.000Z');
  assert.equal(next('30 2 * * *', '2027-10-31T00:30:00Z', 'Europe/Berlin'), '2027-11-01T01:30:00.000Z');
});
