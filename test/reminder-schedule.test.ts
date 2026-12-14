import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REMINDER_SCHEDULE, reminderDue } from '../src/agent/remind.ts';
import { createScheduleService } from '../src/schedule/service.ts';

const schedule = createScheduleService('Europe/Berlin');
const ms = (iso: string) => Date.parse(iso);

test('the reminder pass runs at 08:00 in TZ', () => {
  assert.equal(REMINDER_SCHEDULE, '0 8 * * *');
});

test('a reminder pass with no recorded run is due at once', () => {
  assert.equal(reminderDue(undefined, ms('2026-12-14T12:00:00Z'), schedule), true);
});

test('after the 08:00 run the next pass waits for the next 08:00 in TZ', () => {
  // 08:00 in Berlin in December is 07:00 UTC.
  const last = ms('2026-12-14T07:00:00Z');
  assert.equal(reminderDue(last, ms('2026-12-14T12:00:00Z'), schedule), false);
  assert.equal(reminderDue(last, ms('2026-12-15T06:59:59Z'), schedule), false);
  assert.equal(reminderDue(last, ms('2026-12-15T07:00:00Z'), schedule), true);
});

test('a restart after 08:00 with no run since runs the missed pass once', () => {
  // Last run yesterday; it is 10:00 in Berlin today when the process comes back.
  assert.equal(reminderDue(ms('2026-12-13T07:00:00Z'), ms('2026-12-14T09:00:00Z'), schedule), true);
});

test('a pass that ran after the restart is not repeated the same day', () => {
  assert.equal(reminderDue(ms('2026-12-14T09:00:00Z'), ms('2026-12-14T15:00:00Z'), schedule), false);
});

test('summer time moves 08:00 in TZ to 06:00 UTC', () => {
  const last = ms('2027-06-14T06:00:00Z');
  assert.equal(reminderDue(last, ms('2027-06-15T05:59:59Z'), schedule), false);
  assert.equal(reminderDue(last, ms('2027-06-15T06:00:00Z'), schedule), true);
});
