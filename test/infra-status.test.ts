import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { JobStore } from '../src/store/jobs.ts';
import type { ForgeEvent } from '../src/types.ts';

test('status counts infrastructure retries separately and keeps queued retries and private details safe', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-infra-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_URL: 'http://openhands:8000/',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: 'owner/hello',
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' } }),
    DATA_FILE: join(dir, 'deliveries.json'),
    STATUS_PUBLIC: '1',
  });
  assert.equal(config.mode, 'direct');
  const event = (number: number): ForgeEvent => ({
    type: 'issues.labeled',
    source: 'forgejo',
    sender: { login: null },
    repository: { full_name: 'owner/hello', clone_url: null, html_url: null, default_branch: null },
    issue: { number, title: '', body: '', html_url: null, comments: 0, labels: ['ai:ready'] },
  });
  const now = Date.now();
  const jobs = new JobStore(join(dir, 'jobs.json'));
  jobs.add({
    event: event(1),
    key: 'owner/hello#1:ai:ready',
    label: 'ai:ready',
    created: now,
    status: 'queued',
    infra_retry: 1,
    infra_failures: { provider: 1 },
    conversation_id: 'private-conversation',
    result: 'private-failure-detail',
  });
  jobs.add({
    event: event(2),
    key: 'owner/hello#2:ai:ready',
    label: 'ai:ready',
    created: now,
    status: 'done',
    infra_retry: 2,
    infra_failures: { provider: 1, clone: 1, unknown: 9 },
    error_retry: 4,
    verdict_retry: 2,
  });
  jobs.add({
    event: event(3),
    key: 'owner/hello#3:ai:ready',
    label: 'ai:ready',
    created: now - 8 * 86_400_000,
    status: 'done',
    infra_retry: 1,
    infra_failures: { ci: 1 },
  });
  const dispatcher = new Dispatcher(config, jobs, fetch, console, () => now);
  const server = createApp(config, new DeliveryStore(config.dataFile), undefined, console, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const json = await (await fetch(base + '/status.json')).text();
  const html = await (await fetch(base + '/status')).text();
  const body = JSON.parse(json);
  const { last_7_days: week, last_30_days: month } = body.summary['owner/hello'];
  assert.equal(week.infra_failures, 3);
  assert.deepEqual(week.infra_by_kind, { provider: 2, clone: 1, ci: 0 });
  assert.equal(month.infra_failures, 4);
  assert.deepEqual(month.infra_by_kind, { provider: 2, clone: 1, ci: 1 });
  assert.equal(week.error_retries, 4);
  assert.equal(week.review_retries, 2);
  assert.match(
    body.issues.find((issue: { issue: string }) => issue.issue === 'owner/hello#1').state,
    /^queued: waiting for infrastructure retry$/,
  );
  assert.match(html, /Review \/ error retries<\/th><th>Infrastructure failures<\/th><th>Cost/);
  assert.match(html, /<td>2 \/ 4<\/td><td>3<\/td>/);
  for (const view of [json, html]) assert.doesNotMatch(view, /private-conversation|private-failure-detail/);
});
