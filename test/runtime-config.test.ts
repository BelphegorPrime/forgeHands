import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse, stringify } from 'yaml';
import { historyRoot } from '#src/agent/run-history.js';
import { createForgeHandsServices } from '#src/runtime/services.js';

const routes = { 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } };
const apiSettings = {
  ALLOWED_REPOS: 'owner/test',
  OPENHANDS_API_URL: 'http://127.0.0.1:9/',
  LABEL_ROUTES: JSON.stringify(routes),
};
const secrets = {
  FORGE_WEBHOOK_SECRET: 'forge-credential-for-isolated-test',
  OPENHANDS_API_KEY: 'openhands-credential-for-isolated-test',
};
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.yaml');
  const env = { FORGEHANDS_CONFIG_FILE: file, ...secrets };
  return { dir, file, env };
}

test('first start bootstraps missing defaults without persisting secrets or overwriting an edited file', async (t) => {
  const { dir, file, env } = await fixture(t);
  const canary = 'private-custom-token-for-test';
  const a = createForgeHandsServices({
    ...env,
    ...apiSettings,
    PORT: '9090',
    AGENT_SECRETS: 'CUSTOM_TOKEN',
    CUSTOM_TOKEN: canary,
    NUDGE_MESSAGE: 'do not migrate ' + canary,
  });
  assert.equal(a.config.port, 9090);
  assert.equal(a.config.statusPublic, false);
  assert.deepEqual(parse(await readFile(file, 'utf8')), {
    version: 1,
    forge: { kind: 'forgejo', allowedRepos: ['owner/test'] },
    openHands: { apiUrl: apiSettings.OPENHANDS_API_URL, agentSecretNames: ['CUSTOM_TOKEN'], routes },
    server: { host: '0.0.0.0', port: 9090, publicStatus: false },
    scheduler: { maxConcurrent: 4, maxConcurrentPerTier: 2, maxRunsPerHour: 30 },
    runHistory: { enabled: false, parentContext: false, retentionDays: 90, ticketSnapshot: false },
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ['config.yaml']);
  const custom = stringify({
    version: 1,
    forge: { allowedRepos: ['owner/test'] },
    openHands: { apiUrl: apiSettings.OPENHANDS_API_URL, routes },
    server: { port: 9091 },
  });
  await writeFile(file, custom);
  const b = createForgeHandsServices({ ...env, PORT: '9092' });
  assert.equal(b.config.port, 9091);
  assert.notEqual(a.files, b.files);
  assert.equal(await readFile(file, 'utf8'), custom);
  assert.equal(a.config.port, 9090);
});

test('container startup with a mounted config keeps the legacy internal Forgejo HTTP address', async (t) => {
  const { dir, file, env } = await fixture(t);
  const deployedEnv = {
    ...env,
    FORGE_URL: 'http://forgejo:3000',
    FORGE_TOKEN: 'disposable-fixture-forge-token',
    OPENHANDS_API_URL: 'http://mock:8081',
    OPENHANDS_API_KEY: 'disposable-fixture-agent-token',
    ALLOWED_REPOS: 'fixture/e2e',
    LABEL_ROUTES: '{"ai:ready":{"profile":"11111111-1111-4111-8111-111111111111"}}',
  };
  const first = createForgeHandsServices(deployedEnv);
  assert.equal(first.config.forgeAccess?.url, deployedEnv.FORGE_URL);
  assert.ok((await readdir(dir)).includes('config.yaml'));
  assert.ok(!(await readFile(file, 'utf8')).includes(deployedEnv.FORGE_TOKEN));
  const restarted = createForgeHandsServices(deployedEnv);
  assert.equal(restarted.config.forgeAccess?.url, deployedEnv.FORGE_URL);
});

test('file settings load in direct mode and state stays together across service restarts', async (t) => {
  const { dir, file, env } = await fixture(t);
  const state = join(dir, 'state');
  await mkdir(state);
  await writeFile(
    file,
    stringify({
      version: 1,
      storage: { directory: state },
      forge: { allowedRepos: ['owner/test'], url: 'https://forge.example' },
      runHistory: { enabled: true },
      openHands: {
        apiUrl: 'http://127.0.0.1:9',
        routes: { 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } },
      },
    }),
  );
  const directEnv = { ...env, OPENHANDS_API_KEY: 'test-secret', AGENT_SECRETS: 'FORGE_URL' };
  const { config, jobs, deliveries, files } = createForgeHandsServices(directEnv);
  const read = t.mock.method(files, 'readText');
  assert.ok(jobs);
  await jobs.load();
  await deliveries.load();
  assert.deepEqual(
    read.mock.calls.map(({ arguments: [path] }) => path),
    [jobs.file, deliveries.file],
  );
  assert.equal(config.runHistory, true);
  assert.equal(config.agentSecrets.FORGEJO_URL, 'https://forge.example');
  assert.equal(config.dataFile, join(state, 'deliveries.json'));
  assert.equal(config.jobsFile, join(state, 'jobs.json'));
  assert.equal(historyRoot(config.jobsFile), join(state, 'history'));
  assert(jobs);
  await jobs.load();
  await jobs.write(Date.now());
  await deliveries.load();
  await deliveries.mark('delivery-1');
  const reopened = createForgeHandsServices(directEnv);
  const recovered = reopened.deliveries;
  await recovered.load();
  assert.equal(recovered.has('delivery-1'), true);
  assert.equal((await stat(config.jobsFile)).mode & 0o777, 0o600);
  // Config values are not accepted as values of dynamically named secrets.
  assert.throws(() => createForgeHandsServices({ ...directEnv, AGENT_SECRETS: 'ALLOWED_REPOS' }), /but it is not set/);
  assert.throws(() => createForgeHandsServices({ ...directEnv, JOBS_FILE: '/old/jobs.json' }), /cannot be combined/);
});

test('existing env-only and explicitly set legacy paths keep their old location', async (t) => {
  const { file, env } = await fixture(t);
  const legacy = { ...secrets, ...apiSettings, DATA_FILE: './old/custom.json' };
  assert.equal(createForgeHandsServices(legacy).config.dataFile, './old/custom.json');
  await writeFile(
    file,
    stringify({
      version: 1,
      forge: { allowedRepos: ['owner/test'] },
      openHands: { apiUrl: apiSettings.OPENHANDS_API_URL, routes },
    }),
  );
  assert.equal(
    createForgeHandsServices({ ...env, DATA_FILE: './old/custom.json' }).config.dataFile,
    './old/custom.json',
  );
  assert.deepEqual([...createForgeHandsServices({ ...env, ALLOWED_REPOS: '' }).config.allowedRepos], ['owner/test']);
  assert.equal(createForgeHandsServices({ ...env, PORT: '9096' }).config.port, 9096);
});

test('invalid, oversized or secret-bearing files fail closed and remain untouched', async (t) => {
  const { dir, file, env } = await fixture(t);
  for (const [contents, error] of [
    ['{ unparseable-private-value', /valid YAML/],
    ['version: 2\n', /requires version: 1/],
    ['version: 1\nversion: 1\n', /duplicate keys/],
    ['version: 1\nforge: &f {kind: forgejo}\nserver: *f\n', /aliases/],
    ['version: 1\nforge: {allowedRepos: owner/test}\n', /unsupported value type/],
    ['version: 1\nopenHands: {apiKey: private-value}\n', /unsupported setting/],
    ['version: 1\nstorage: {directory: /not-a-forgehands-state-dir}\n', /existing, writable/],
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
    () => createForgeHandsServices({ ...env, FORGEHANDS_CONFIG_FILE: join(dir, 'missing', 'config.yaml') }),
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
  const child = spawn(process.execPath, ['dist/src/index.js'], {
    env: { ...env, ...apiSettings, HOST: '127.0.0.1', PORT: String(address.port) },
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
  assert.match(startOutput, /ForgeHands \(direct mode\) listening on/);
  const response = await fetch('http://127.0.0.1:' + address.port + '/healthz', { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200);
  assert.equal(parse(await readFile(file, 'utf8')).version, 1);
});

test('a saved live edit changes the running config atomically; partial, unsafe and deleted configs do not', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  const initial = {
    forge: { allowedRepos: ['owner/test'] },
    openHands: {
      apiUrl: 'http://127.0.0.1:9',
      routes: { 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } },
    },
    runHistory: { enabled: true, ticketSnapshot: true },
    scheduler: { maxConcurrent: 2 },
  };
  const doc = (sections: Record<string, unknown>) => stringify({ version: 1, ...sections });
  await writeFile(file, doc(initial));
  const runtime = createForgeHandsServices({ ...env, OPENHANDS_API_KEY: 'test-secret' });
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
  await replace(
    doc({ ...initial, runHistory: { enabled: false, ticketSnapshot: false }, scheduler: { maxConcurrent: 4 } }),
  );
  await expectMessage('live settings reloaded');
  assert.equal(runtime.config, current);
  assert.equal(current.runHistory, false);
  assert.equal(current.runHistoryTicketSnapshot, false);
  assert.equal(current.maxConcurrent, 4);

  await replace(doc({ ...initial, scheduler: { maxConcurrent: 'private-invalid-value' } }));
  await expectMessage('invalid or unreadable');
  assert.equal(current.runHistory, false);
  assert.equal(current.runHistoryTicketSnapshot, false);
  assert.equal(current.maxConcurrent, 4);
  assert(!logs.some((line) => line.includes('private-invalid-value')));

  await replace(doc({ ...initial, scheduler: { maxConcurrent: 7 }, forge: { allowedRepos: ['other/repo'] } }));
  await expectMessage('restart-only');
  assert.equal(current.maxConcurrent, 4);
  assert.deepEqual([...current.allowedRepos], ['owner/test']);

  await rm(file);
  await expectMessage('file is missing');
  assert.deepEqual(await readdir(dir), []);
  await replace(doc({ ...initial, scheduler: { maxConcurrent: 5 } }));
  await expectMessage('live settings reloaded');
  assert.equal(current.runHistory, true);
  assert.equal(current.runHistoryTicketSnapshot, true);
  assert.equal(current.maxConcurrent, 5);
});

const policyPath = {
  'owner/test': { worker: 'FORGEHANDS_WORKER_TOKEN', reviewer: 'broker-required' },
};

test('the mounted policy resolves roles from the environment and an environment copy of it is ignored', async (t) => {
  const { file, env } = await fixture(t);
  await writeFile(
    file,
    stringify({
      version: 1,
      forge: { allowedRepos: ['owner/test'] },
      openHands: {
        apiUrl: 'http://127.0.0.1:9',
        repositoryCredentials: policyPath,
      },
    }),
  );
  const runtime = createForgeHandsServices({
    ...env,
    ...apiSettings,
    FORGEHANDS_WORKER_TOKEN: 'fixture-worker-token-0001',
    REPOSITORY_CREDENTIALS: JSON.stringify({ 'other/repo': { worker: 'FORGEHANDS_WORKER_TOKEN' } }),
  });
  assert.deepEqual([...(runtime.config.repositoryCredentials?.keys() ?? [])], ['owner/test']);
  assert.deepEqual(runtime.config.repositoryCredentials?.get('owner/test')?.worker, {
    mode: 'static',
    value: 'fixture-worker-token-0001',
  });
});

test('a file without the policy starts as before and keeps the legacy routes', async (t) => {
  const { env } = await fixture(t);
  const runtime = createForgeHandsServices({ ...env, ...apiSettings, REPOSITORY_CREDENTIALS: '{"owner/test":{}}' });
  assert.equal(runtime.config.repositoryCredentials, undefined);
  assert.equal(runtime.config.routes.has('ai:ready'), true);
});

test('an invalid policy in the mounted file stops the start and names the locator, not a value', async (t) => {
  const { file, env } = await fixture(t);
  await writeFile(
    file,
    stringify({
      version: 1,
      forge: { allowedRepos: ['owner/test'] },
      openHands: { apiUrl: 'http://127.0.0.1:9', repositoryCredentials: { 'owner/test': { worker: 'UNSET_BINDING' } } },
    }),
  );
  assert.throws(
    () => createForgeHandsServices({ ...env, ...apiSettings }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^openHands\.repositoryCredentials, entry 1, role worker: the binding is not set/);
      return true;
    },
  );
});

test('a duplicate key in the mounted policy stops the start', async (t) => {
  const { file, env } = await fixture(t);
  await writeFile(
    file,
    [
      'version: 1',
      'forge:',
      '  allowedRepos: [owner/test]',
      'openHands:',
      '  apiUrl: http://127.0.0.1:9',
      '  repositoryCredentials:',
      '    owner/test: {worker: FORGEHANDS_WORKER_TOKEN}',
      '    owner/test: {reviewer: FORGEHANDS_WORKER_TOKEN}',
      '',
    ].join('\n'),
  );
  assert.throws(
    () => createForgeHandsServices({ ...env, ...apiSettings, FORGEHANDS_WORKER_TOKEN: 'fixture-worker-token-0001' }),
    /without duplicate keys/,
  );
});

test('a live edit of the policy is refused as restart-only and the running policy stays', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  const doc = (policy: Record<string, unknown>) =>
    stringify({
      version: 1,
      forge: { allowedRepos: ['owner/test'] },
      openHands: {
        apiUrl: 'http://127.0.0.1:9',
        routes: { 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } },
        repositoryCredentials: policy,
      },
      scheduler: { maxConcurrent: 2 },
    });
  await writeFile(file, doc({ 'owner/test': { worker: 'FORGEHANDS_WORKER_TOKEN' } }));
  const runtime = createForgeHandsServices({ ...env, FORGEHANDS_WORKER_TOKEN: 'fixture-worker-token-0001' });
  const before = runtime.config.repositoryCredentials;
  const logs: string[] = [];
  t.after(runtime.watchConfig((message) => logs.push(message)));
  const temp = join(dir, 'config.next');
  await writeFile(temp, doc({ 'owner/test': { reviewer: 'FORGEHANDS_WORKER_TOKEN' } }));
  await rename(temp, file);
  for (let n = 0; n < 32 && !logs.some((line) => line.includes('restart-only')); n++) await sleep(80);
  assert.ok(logs.some((line) => line.includes('restart-only')));
  assert.equal(runtime.config.repositoryCredentials, before);
  assert.deepEqual(runtime.config.repositoryCredentials?.get('owner/test')?.worker, {
    mode: 'static',
    value: 'fixture-worker-token-0001',
  });
});

const instanceSecrets = {
  ALPHA_TOKEN: 'fixture-alpha-token-0001',
  ALPHA_SECRET: 'fixture-alpha-webhook-0001',
  BETA_TOKEN: 'fixture-beta-token-0002',
  BETA_SECRET: 'fixture-beta-webhook-0002',
};
const instanceForgeList = [
  {
    name: 'default',
    kind: 'forgejo',
    url: 'https://alpha.example',
    tokenEnv: 'ALPHA_TOKEN',
    webhookSecretEnv: 'ALPHA_SECRET',
  },
  { name: 'beta', kind: 'gitea', url: 'https://beta.example', tokenEnv: 'BETA_TOKEN', webhookSecretEnv: 'BETA_SECRET' },
];

function instanceDocument(repositoryInstances?: unknown) {
  return stringify({
    version: 1,
    forges: instanceForgeList,
    forge: { allowedRepos: ['owner/test'] },
    openHands: { apiUrl: 'http://127.0.0.1:9', routes },
    ...(repositoryInstances === undefined ? {} : { repositoryInstances }),
  });
}

test('repository-instance bindings are read from the mounted file with only names, URLs and kinds in the snapshot', async (t) => {
  const { file, env } = await fixture(t);
  await writeFile(
    file,
    instanceDocument({
      'owner/test': 'default',
      'owner/other': 'beta',
      'owner/null': null,
      'owner/list': ['default', 'beta'],
      'owner/map': { name: 'default' },
      'owner/empty': '',
      'owner/exact': 'Default',
      'Owner/Default': 'default',
      'Owner/Case': 'default',
      ' owner/space ': 'default',
      'owner/collide': 'default',
      'Owner/Collide': 'beta',
      ' owner/collide2 ': 'beta',
      'owner/collide2': 'default',
      'owner/separator': 'default',
      'owner / separator': 'beta',
      'owner / separator2': 'beta',
      'owner/separator2': 'default',
      'owner/separator3': 'default',
      'owner/ separator3': 'beta',
    }),
  );
  const runtime = createForgeHandsServices({ ...env, ...instanceSecrets });
  const routing = runtime.config.repositoryInstanceRouting;
  assert.ok(routing);
  assert.equal(routing.bindings.get('owner/test'), 'default');
  assert.equal(routing.bindings.get('owner/other'), 'beta');
  // Exact names are not normalized into a configured instance.
  assert.equal(routing.bindings.get('owner/exact'), 'Default');
  assert.equal(routing.bindings.get('owner/null'), null);
  assert.equal(routing.bindings.get('owner/list'), null);
  assert.equal(routing.bindings.get('owner/map'), null);
  assert.equal(routing.bindings.get('owner/empty'), null);
  // Case and whitespace variants never grant a binding; a collision makes the repository ambiguous in either order.
  assert.equal(routing.bindings.get('owner/default'), null);
  assert.equal(routing.bindings.get('owner/case'), null);
  assert.equal(routing.bindings.get('owner/space'), null);
  assert.equal(routing.bindings.get('owner/collide'), null);
  assert.equal(routing.bindings.get('owner/collide2'), null);
  // Whitespace around the owner/repo separator collides in either order too, and never grants its own binding.
  assert.equal(routing.bindings.get('owner/separator'), null);
  assert.equal(routing.bindings.get('owner/separator2'), null);
  assert.equal(routing.bindings.get('owner/separator3'), null);
  assert.equal(routing.bindings.has('owner / separator'), false);
  assert.equal(routing.bindings.has('owner/ separator3'), false);
  assert.equal(routing.bindings.has('owner/missing'), false);
  assert.equal(routing.bindings.size, 15);
  assert.deepEqual(routing.instances.get('default'), { url: 'https://alpha.example', kind: 'forgejo' });
  assert.deepEqual(routing.instances.get('beta'), { url: 'https://beta.example', kind: 'gitea' });
  for (const instance of routing.instances.values()) assert.deepEqual(Object.keys(instance).sort(), ['kind', 'url']);
  const sentence = JSON.stringify([...routing.instances]);
  for (const secret of [...Object.values(instanceSecrets), ...Object.values(secrets)]) assert(!sentence.includes(secret));
});

test('a missing or invalid repository-instance map grants no bindings and an environment copy is ignored', async (t) => {
  const { file, env } = await fixture(t);
  const configured = { ...env, ...instanceSecrets, REPOSITORY_INSTANCES: '{"owner/test":"default"}' };
  await writeFile(file, instanceDocument());
  const missing = createForgeHandsServices(configured);
  assert.equal(missing.config.repositoryInstanceRouting?.bindings.size, 0);
  assert.equal(missing.config.repositoryInstanceRouting?.instances.get('default')?.url, 'https://alpha.example');
  for (const invalid of [['owner/test'], 'owner/test', 42, null]) {
    await writeFile(file, instanceDocument(invalid));
    const runtime = createForgeHandsServices(configured);
    assert.equal(runtime.config.repositoryInstanceRouting?.bindings.size, 0);
  }
});

test('repository-instance bindings keep the yaml reader refusals for duplicate keys, aliases and custom tags', async (t) => {
  const { file, env } = await fixture(t);
  const header = 'version: 1\nforge:\n  allowedRepos: [owner/test]\nopenHands:\n  apiUrl: http://127.0.0.1:9\n';
  for (const contents of [
    header + 'repositoryInstances:\n  owner/test: default\n  owner/test: beta\n',
    header + 'repositoryInstances:\n  owner/test: &i default\n  owner/other: *i\n',
    header + 'repositoryInstances:\n  owner/test: !!custom default\n',
  ]) {
    await writeFile(file, contents);
    assert.throws(() => createForgeHandsServices({ ...env, ...apiSettings }), /without duplicate keys, aliases or custom tags/);
  }
});

test('a live edit of the repository-instance bindings is refused as restart-only without logging the bindings', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  await writeFile(file, instanceDocument({ 'owner/test': 'default' }));
  const runtime = createForgeHandsServices({ ...env, ...instanceSecrets });
  const before = runtime.config.repositoryInstanceRouting;
  const logs: string[] = [];
  t.after(runtime.watchConfig((message) => logs.push(message)));
  const temp = join(dir, 'config.next');
  await writeFile(temp, instanceDocument({ 'owner/test': 'beta', 'owner/other': 'default' }));
  await rename(temp, file);
  for (let n = 0; n < 32 && !logs.some((line) => line.includes('restart-only')); n++) await sleep(80);
  assert.ok(logs.some((line) => line.includes('restart-only')));
  assert.equal(runtime.config.repositoryInstanceRouting, before);
  assert.equal(before?.bindings.get('owner/test'), 'default');
  for (const line of logs) {
    assert(!line.includes('owner/test'));
    assert(!line.includes('owner/other'));
    assert(!line.includes('beta'));
  }
});

test('a live edit from .inf to null in the repository-instance bindings beside a live setting edit is refused', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  await writeFile(file, instanceDocument({ 'owner/test': Infinity }));
  const runtime = createForgeHandsServices({ ...env, ...instanceSecrets });
  const before = runtime.config.repositoryInstanceRouting;
  const logs: string[] = [];
  t.after(runtime.watchConfig((message) => logs.push(message)));
  const temp = join(dir, 'config.next');
  await writeFile(
    temp,
    stringify({
      version: 1,
      forges: instanceForgeList,
      forge: { allowedRepos: ['owner/test'] },
      openHands: { apiUrl: 'http://127.0.0.1:9', routes },
      scheduler: { maxConcurrent: 2 },
      repositoryInstances: { 'owner/test': null },
    }),
  );
  await rename(temp, file);
  for (let n = 0; n < 32 && !logs.some((line) => line.includes('restart-only')); n++) await sleep(80);
  assert.ok(logs.some((line) => line.includes('restart-only')));
  assert(!logs.some((line) => line.includes('live settings reloaded')));
  assert.equal(runtime.config.repositoryInstanceRouting, before);
  assert.equal(runtime.config.maxConcurrent, 4);
  for (const line of logs) assert(!line.includes('owner/test'));
});

const factoryProfilesDoc = (maxConcurrent: number, factoryProfiles?: unknown) =>
  stringify({
    version: 1,
    forge: { allowedRepos: ['owner/test'] },
    openHands: { apiUrl: 'http://127.0.0.1:9', routes },
    scheduler: { maxConcurrent },
    ...(factoryProfiles === undefined ? {} : { factory_profiles: factoryProfiles }),
  });
const validFactoryProfiles = {
  profiles: [
    {
      id: 'standard',
      version: 1,
      max_budget: 1.5,
      overridable: ['max_budget'],
      checks: [],
    },
  ],
  factories: [{ repository: 'owner/test', profile: 'standard', overrides: { max_budget: 0.5 } }],
};

test('a start with a factory profile that names an unregistered check stops before any service runs', async (t) => {
  const { file, env } = await fixture(t);
  await writeFile(
    file,
    factoryProfilesDoc(4, {
      profiles: [{ id: 'standard', version: 1, checks: [{ id: 'not-built-in', version: 1 }] }],
    }),
  );
  assert.throws(() => createForgeHandsServices({ ...env }), /not registered/);
});

test('a live edit that adds factory_profiles is refused as restart-only and the live setting beside it waits', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  await writeFile(file, factoryProfilesDoc(4));
  const runtime = createForgeHandsServices({ ...env });
  const logs: string[] = [];
  t.after(runtime.watchConfig((message) => logs.push(message)));
  const temp = join(dir, 'config.next');
  await writeFile(temp, factoryProfilesDoc(2, validFactoryProfiles));
  await rename(temp, file);
  for (let n = 0; n < 32 && !logs.some((line) => line.includes('restart-only')); n++) await sleep(80);
  assert.ok(logs.some((line) => line.includes('restart-only')));
  assert(!logs.some((line) => line.includes('live settings reloaded')));
  assert.equal(runtime.config.maxConcurrent, 4);
});

test('a live edit of the workflows section is refused as restart-only and the running plan stays', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  const document = (maxConcurrent: number, timeout: number) => {
    const base = parse(factoryProfilesDoc(maxConcurrent)) as Record<string, unknown>;
    const stage = { id: 'fix', route: 'ai:ready', timeout_minutes: timeout };
    const definition = {
      id: 'bugfix',
      version: 1,
      trigger: { label: 'ai:bugfix' },
      repositories: ['owner/test'],
      on_failure: 'human',
      stages: [stage],
    };
    return stringify({ ...base, workflows: { version: 1, definitions: [definition] } });
  };
  await writeFile(file, document(4, 60));
  const runtime = createForgeHandsServices({ ...env });
  const logs: string[] = [];
  t.after(runtime.watchConfig((message) => logs.push(message)));
  const temp = join(dir, 'config.next');
  await writeFile(temp, document(2, 90));
  await rename(temp, file);
  for (let n = 0; n < 32 && !logs.some((line) => line.includes('restart-only')); n++) await sleep(80);
  assert.ok(logs.some((line) => line.includes('restart-only')));
  assert(!logs.some((line) => line.includes('live settings reloaded')));
  assert.equal(runtime.config.maxConcurrent, 4);
  assert.equal(runtime.config.workflows?.definitions[0].stages[0].timeoutMinutes, 60);
});

test('a live edit that makes factory_profiles invalid is refused and the previous settings stay', {
  timeout: 10000,
}, async (t) => {
  const { dir, file, env } = await fixture(t);
  await writeFile(file, factoryProfilesDoc(4, validFactoryProfiles));
  const runtime = createForgeHandsServices({ ...env });
  const logs: string[] = [];
  t.after(runtime.watchConfig((message) => logs.push(message)));
  const temp = join(dir, 'config.next');
  await writeFile(
    temp,
    factoryProfilesDoc(2, {
      profiles: [{ id: 'standard', version: 1, checks: [{ id: 'not-built-in', version: 1 }] }],
    }),
  );
  await rename(temp, file);
  for (let n = 0; n < 32 && !logs.some((line) => line.includes('previous settings remain')); n++) await sleep(80);
  assert.ok(logs.some((line) => line.includes('previous settings remain')));
  assert(!logs.some((line) => line.includes('live settings reloaded')));
  assert.equal(runtime.config.maxConcurrent, 4);
});
