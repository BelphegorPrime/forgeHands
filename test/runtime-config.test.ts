import '../src/ai/reflect.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { historyRoot } from '../src/agent/run-history.ts';
import { createForgeHandsServices } from '../src/runtime/services.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { JobStore } from '../src/store/jobs.ts';

const relaySettings = { ALLOWED_REPOS: 'owner/test', OPENHANDS_WEBHOOK_URL: 'http://127.0.0.1:9/' };
const secrets = {
  FORGE_WEBHOOK_SECRET: 'forge-credential-for-isolated-test',
  OPENHANDS_WEBHOOK_SECRET: 'openhands-credential-for-isolated-test',
};
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const env = { FORGEHANDS_CONFIG_FILE: file, ...secrets };
  return { dir, file, env };
}

test('first start bootstraps missing defaults without persisting secrets or overwriting an edited file', async (t) => {
  const { dir, file, env } = await fixture(t);
  const canary = 'private-custom-token-for-test';
  const a = createForgeHandsServices({
    ...env,
    ...relaySettings,
    PORT: '9090',
    AGENT_SECRETS: 'CUSTOM_TOKEN',
    CUSTOM_TOKEN: canary,
    NUDGE_MESSAGE: 'do not migrate ' + canary,
  });
  assert.equal(a.config.port, 9090);
  assert.equal(a.config.statusPublic, false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    version: 1,
    settings: {
      FORGE: 'forgejo',
      HOST: '0.0.0.0',
      PORT: '9090',
      STATUS_PUBLIC: false,
      ...relaySettings,
      AGENT_SECRETS: 'CUSTOM_TOKEN',
    },
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ['config.json']);
  const custom = JSON.stringify({ version: 1, settings: { ...relaySettings, PORT: 9091 } });
  await writeFile(file, custom);
  const b = createForgeHandsServices({ ...env, PORT: '9092' });
  assert.equal(b.config.port, 9091);
  assert.notEqual(a.files, b.files);
  assert.equal(await readFile(file, 'utf8'), custom);
  assert.equal(a.config.port, 9090);
});

test('file settings load in direct mode and state stays together across service restarts', async (t) => {
  const { dir, file, env } = await fixture(t);
  const state = join(dir, 'state');
  await mkdir(state);
  const json = {
    version: 1,
    dataDirectory: state,
    settings: {
      ALLOWED_REPOS: 'owner/test',
      OPENHANDS_API_URL: 'http://127.0.0.1:9',
      FORGE_URL: 'https://forge.example',
      RUN_HISTORY: true,
      LABEL_ROUTES: { 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } },
    },
  };
  await writeFile(file, JSON.stringify(json));
  const directEnv = { ...env, OPENHANDS_API_KEY: 'test-secret', AGENT_SECRETS: 'FORGE_URL' };
  const { config, files } = createForgeHandsServices(directEnv);
  assert.equal(config.mode, 'direct');
  assert.equal(config.runHistory, true);
  assert.equal(config.agentSecrets.FORGEJO_URL, 'https://forge.example');
  assert.equal(config.dataFile, join(state, 'deliveries.json'));
  assert.equal(config.jobsFile, join(state, 'jobs.json'));
  assert.equal(historyRoot(config.jobsFile), join(state, 'history'));
  const jobs = new JobStore(config.jobsFile, console, files);
  await jobs.load();
  await jobs.write(Date.now());
  const deliveries = new DeliveryStore(config.dataFile, files);
  await deliveries.load();
  await deliveries.mark('delivery-1');
  const reopened = createForgeHandsServices(directEnv);
  const recovered = new DeliveryStore(reopened.config.dataFile, reopened.files);
  await recovered.load();
  assert.equal(recovered.has('delivery-1'), true);
  assert.equal((await stat(config.jobsFile)).mode & 0o777, 0o600);
  // Config values are not accepted as values of dynamically named secrets.
  assert.throws(() => createForgeHandsServices({ ...directEnv, AGENT_SECRETS: 'ALLOWED_REPOS' }), /but it is not set/);
  assert.throws(() => createForgeHandsServices({ ...directEnv, JOBS_FILE: '/old/jobs.json' }), /cannot be combined/);
});

test('existing env-only and explicitly set legacy paths keep their old location', async (t) => {
  const { file, env } = await fixture(t);
  const legacy = { ...secrets, ...relaySettings, DATA_FILE: './old/custom.json' };
  assert.equal(createForgeHandsServices(legacy).config.dataFile, './old/custom.json');
  await writeFile(file, JSON.stringify({ version: 1, settings: relaySettings }));
  assert.equal(
    createForgeHandsServices({ ...env, DATA_FILE: './old/custom.json' }).config.dataFile,
    './old/custom.json',
  );
  assert.deepEqual([...createForgeHandsServices({ ...env, ALLOWED_REPOS: '' }).config.allowedRepos], ['owner/test']);
  assert.equal(createForgeHandsServices({ ...legacy, FORGEHANDS_CONFIG_FILE: '', PORT: '9095' }).config.port, 9095);
  assert.equal(createForgeHandsServices({ ...env, PORT: '9096' }).config.port, 9096);
});

test('invalid, oversized or secret-bearing files fail closed and remain untouched', async (t) => {
  const { dir, file, env } = await fixture(t);
  for (const [contents, error] of [
    ['{ unparseable-private-value', /valid JSON/],
    [JSON.stringify({ version: 2, settings: {} }), /requires version 1/],
    [JSON.stringify({ version: 1, settings: { OPENHANDS_API_KEY: 'private-value' } }), /unsupported setting/],
    [JSON.stringify({ version: 1, dataDirectory: '/not-a-forgehands-state-dir', settings: {} }), /existing, writable/],
    [' '.repeat(256 * 1024 + 1), /at most 256 KiB/],
  ] as const) {
    await writeFile(file, contents);
    assert.throws(
      () => createForgeHandsServices(env),
      (err: Error) => error.test(err.message) && !err.message.includes('private-value'),
    );
    assert.equal(await readFile(file, 'utf8'), contents);
  }
  assert.throws(
    () => createForgeHandsServices({ ...env, FORGEHANDS_CONFIG_FILE: join(dir, 'missing', 'config.json') }),
    /could not be created/,
  );
});

test('node entry point bootstraps config and serves health from a temporary mount', { timeout: 10000 }, async (t) => {
  const { file, env } = await fixture(t);
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address !== 'string');
  listener.close();
  await once(listener, 'close');
  const child = spawn(process.execPath, ['src/index.ts'], {
    env: { ...env, ...relaySettings, HOST: '127.0.0.1', PORT: String(address.port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'close');
  t.after(async () => {
    child.kill('SIGTERM');
    await exit;
  });
  let startOutput = '';
  for await (const chunk of child.stdout) {
    startOutput += String(chunk);
    if (startOutput.includes('listening on')) break;
  }
  assert.match(startOutput, /ForgeHands \(webhook mode\) listening on/);
  const response = await fetch('http://127.0.0.1:' + address.port + '/healthz', { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 1);
});

test('a saved live edit changes the running config atomically; partial, unsafe and deleted configs do not', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  const initial = {
    ALLOWED_REPOS: 'owner/test',
    OPENHANDS_API_URL: 'http://127.0.0.1:9',
    RUN_HISTORY: true,
    MAX_CONCURRENT: 2,
    LABEL_ROUTES: { 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } },
  };
  const doc = (settings: Record<string, unknown>) => JSON.stringify({ version: 1, settings });
  await writeFile(file, doc(initial));
  const runtime = createForgeHandsServices({ ...env, OPENHANDS_API_KEY: 'test-secret' });
  assert.equal(runtime.config.mode, 'direct');
  const current = runtime.config;
  const logs: string[] = [];
  t.after(runtime.watchConfig((message) => logs.push(message)));
  async function expectMessage(fragment: string) {
    for (let n = 0; n < 32; n++) {
      if (logs.at(-1)?.includes(fragment)) return;
      await sleep(80);
    }
    assert.fail('Expected config watcher result: ' + fragment);
  }
  async function replace(text: string) {
    const temp = join(dir, 'config.next');
    await writeFile(temp, text);
    await rename(temp, file);
  }
  await replace(doc({ ...initial, RUN_HISTORY: false, MAX_CONCURRENT: 4 }));
  await expectMessage('live settings reloaded');
  assert.equal(runtime.config, current);
  assert.equal(current.runHistory, false);
  assert.equal(current.maxConcurrent, 4);

  await replace(doc({ ...initial, RUN_HISTORY: true, MAX_CONCURRENT: 'private-invalid-value' }));
  await expectMessage('invalid or unreadable');
  assert.equal(current.runHistory, false);
  assert.equal(current.maxConcurrent, 4);
  assert(!logs.some((line) => line.includes('private-invalid-value')));

  await replace(doc({ ...initial, MAX_CONCURRENT: 7, ALLOWED_REPOS: 'other/repo' }));
  await expectMessage('restart-only');
  assert.equal(current.maxConcurrent, 4);
  assert.deepEqual([...current.allowedRepos], ['owner/test']);

  await rm(file);
  await expectMessage('file is missing');
  assert.deepEqual(await readdir(dir), []);
  await replace(doc({ ...initial, MAX_CONCURRENT: 5 }));
  await expectMessage('live settings reloaded');
  assert.equal(current.runHistory, true);
  assert.equal(current.maxConcurrent, 5);
});
