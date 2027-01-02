import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Dispatcher } from '#src/agent/dispatch.js';
import { loadConfig } from '#src/config.js';
import { Scope } from '#src/runtime/container.js';
import { registerDispatcher } from '#src/runtime/dispatcher.js';
import { createCheckRegistry } from '#src/runtime/extensions.js';
import { createStateFiles } from '#src/runtime/files.js';
import {
  checkRegistryService,
  clockService,
  directConfig,
  fetchService,
  jobLedger,
  loggerService,
  stateFilesService,
} from '#src/runtime/tokens.js';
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
  scope.value(stateFilesService, createStateFiles());
  scope.value(checkRegistryService, createCheckRegistry());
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

test('the dispatcher writes run history through the state files the scope provides', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig(env());
  const jobsFile = join(dir, 'jobs.json');
  const jobs = new JobStore(jobsFile);
  await jobs.load();

  // A fake that records the atomic replaces: the digest must go through it, not through the default helper.
  const writes: string[] = [];
  const files = {
    readText: async () => '',
    writeText: async (file: string) => {
      writes.push(file);
    },
  };
  const scope = new Scope();
  scope.value(directConfig, config);
  scope.value(jobLedger, jobs);
  scope.value(fetchService, fakeApi() as typeof fetch);
  scope.value(loggerService, quiet);
  scope.value(clockService, () => 1_000_000);
  scope.value(stateFilesService, files);
  scope.value(checkRegistryService, createCheckRegistry());
  const dispatcher = registerDispatcher(scope);

  const run = {
    repository: 'owner/hello',
    issue: 26,
    kind: 'issue',
    label: 'ai:ready',
    finished: 1_000_000,
    result: 'finished',
    conversationId: 'scope-test',
  };
  await dispatcher.runHistory.capture(run, { metadataOnly: true, outcome: Promise.resolve('merged') }).complete;
  assert.equal(writes.length, 1);
  assert.match(writes[0], /conversation-[a-f0-9]{64}\.md$/);
  assert.ok(writes[0].startsWith(dispatcher.runHistory.root));
  await scope.dispose();
});
