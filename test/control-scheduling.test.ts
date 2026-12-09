// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Control scheduling: a durable control hold keeps the matching jobs queued while unrelated work starts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { ctx, quiet, env, fakeApi, event, starts } from './helpers/direct.ts';
import { applyControl } from '../src/agent/control.ts';
import { JobStore } from '../src/store/jobs.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';

async function setup() {
  const config = loadConfig(env({ ALLOWED_REPOS: 'owner/hello,owner/other', MAX_CONCURRENT: '5', MAX_RUNS_PER_HOUR: '1000' }));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = new Dispatcher(config, jobs, fakeApi(), quiet, () => ctx.clock);
  return { config, jobs, dispatcher };
}

function seed(jobs, label, number, repository = 'owner/hello', created = ctx.clock) {
  const e = event(label, number, { repository: { full_name: repository, clone_url: 'https://forge.example/' + repository + '.git', default_branch: 'main' } });
  return jobs.add({ key: repository + '#' + number + ':' + label, label, event: e, status: 'queued', created });
}

test('a repository pause keeps the older matching job queued while a newer job of another repository starts', async () => {
  const { jobs, dispatcher } = await setup();
  const held = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  const other = seed(jobs, 'ai:ready', 2, 'owner/other', ctx.clock + 1);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  assert.equal(dispatcher.scheduler.pickNext(ctx.clock, new Set()), other);
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(held.status, 'queued');
  assert.equal(other.status, 'running');
});
