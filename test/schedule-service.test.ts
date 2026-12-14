import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createScheduleService } from '../src/schedule/service.ts';
import { createForgeHandsServices } from '../src/runtime/services.ts';

const direct = {
  ALLOWED_REPOS: 'owner/repo',
  OPENHANDS_API_URL: 'https://openhands.example',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  FORGE_WEBHOOK_SECRET: 's'.repeat(24),
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};

test('the container gives the configured zone to every schedule it hands out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-schedule-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const services = createForgeHandsServices({
    ...direct,
    TZ: 'Europe/Berlin',
    DATA_FILE: join(dir, 'd.json'),
    JOBS_FILE: join(dir, 'j.json'),
  });
  assert.equal(services.schedule.timezone, 'Europe/Berlin');
  const run = services.schedule.nextRun(services.schedule.parse('0 8 * * *'), new Date('2026-12-14T00:00:00Z'));
  assert.equal(run?.toISOString(), '2026-12-14T07:00:00.000Z');
});

test('a schedule service parses macros and reports bad expressions with the field name', () => {
  const service = createScheduleService('UTC');
  assert.equal(
    service.nextRun(service.parse('@hourly'), new Date('2026-12-14T10:20:00Z'))?.toISOString(),
    '2026-12-14T11:00:00.000Z',
  );
  assert.throws(() => service.parse('0 25 * * *'), { message: 'cron hour "25" must be between 0 and 23' });
});
