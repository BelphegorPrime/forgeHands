import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Dispatcher } from '#src/agent/dispatch.js';
import { loadConfig } from '#src/config.js';
import { Scope } from '#src/runtime/container.js';
import { registerDispatcher } from '#src/runtime/dispatcher.js';
import { clockService, directConfig, fetchService, jobLedger, loggerService } from '#src/runtime/tokens.js';
import { JobStore } from '#src/store/jobs.js';
import { env, fakeApi, quiet } from './helpers/direct.ts';

test('the scope builds the dispatcher with the services it is given, and disposing the scope stops it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig(env());
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();

  // The optional notifier and tracing are not registered: the dispatcher takes its defaults for them.
  const scope = new Scope();
  scope.value(directConfig, config);
  scope.value(jobLedger, jobs);
  scope.value(fetchService, fakeApi() as typeof fetch);
  scope.value(loggerService, quiet);
  scope.value(clockService, () => 1_000_000);
  const dispatcher = registerDispatcher(scope);
  assert.ok(dispatcher instanceof Dispatcher);
  assert.equal(scope.resolve(Dispatcher), dispatcher, 'the dispatcher is a singleton of its scope');

  let stopped = 0;
  dispatcher.stop = () => {
    stopped += 1;
  };
  await scope.dispose();
  assert.equal(stopped, 1);
});
