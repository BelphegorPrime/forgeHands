// @ts-nocheck -- fixtures and fakes are deliberately loose, as in test/ledger-file.test.ts (src/ is checked strictly).
// The zod schemas of the ledger file. Every version from 2 to LEDGER_VERSION loads to the same state, one invalid entry is dropped alone,
// and the version gate and its message are unchanged.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { JobStore, LEDGER_VERSION } from '#src/store/jobs.js';
import { decodeControlRecord, isProviderBlock, LEDGER_SCHEMAS, ledgerDecoder } from '#src/store/ledger-schema.js';

const DAY = 86400000;
const NOW = 1_700_000_000_000;
const repo = 'owner/hello';
let dir;

const event = (number) => ({
  type: 'issues.labeled',
  label: 'ai:ready',
  repository: { full_name: repo },
  issue: { number, title: 'T', body: '', labels: [] },
  sender: { login: 'marcel' },
});
const job = (id, number, over = {}) => ({
  id,
  key: repo + '#' + number + ':ai:ready',
  label: 'ai:ready',
  event: event(number),
  status: 'done',
  created: NOW - DAY,
  finished: NOW - DAY,
  attempts: 0,
  ...over,
});

// The file as each version wrote it, with the same jobs. A version 2 to 4 file lacks waiting_for_local and audit: the migrations add them,
// so every version reads to the same state. A version 5 and later file already has both.
function fixtureAt(version) {
  const current = version >= 5;
  const waiting = job('w', 2, {
    status: 'waiting',
    waiting_for: [7],
    ...(current ? { waiting_for_local: [] } : {}),
  });
  return {
    ...(version === undefined ? {} : { version }),
    jobs: [job('a', 1), waiting],
    ...(current
      ? { audit: { events: [], gaps: [{ kind: 'legacy' }], retainedFromSequence: 1, highWaterSequence: 0 } }
      : {}),
    meta: {
      digest_sent: '2023-11-14',
      clone_breaker: {
        state: 'closed',
        incident: 0,
        opened_at: null,
        retry_at: null,
        notified: false,
        trial: null,
        failures: [],
      },
      control: {
        global: {
          scope: 'global',
          action: 'pause',
          since: new Date(NOW).toISOString(),
          actor: 'marcel',
          reason: 'maintenance',
        },
      },
    },
  };
}

// Loads a ledger file with a logger that records what the store logs, then writes it back.
async function loadAndSave(content) {
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify(content));
  const logs = [];
  const store = new JobStore(file, { error: (message) => logs.push(message) });
  await store.load(NOW);
  await store.persist(NOW);
  return { store, logs, saved: JSON.parse(await readFile(file, 'utf8')) };
}

const validBlock = {
  repository: repo,
  number: 4,
  subject: 'issue',
  job: 'j',
  tier: 'smart',
  route: 'ai:ready',
  head: null,
  label: 'ai:ready',
  actor: 'forgehands',
  addId: 1,
  addedAt: 1,
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-ledger-zod-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('every version from 2 to the current one loads to the same state and is saved in the same shape', async () => {
  const reference = await loadAndSave(fixtureAt(LEDGER_VERSION));
  assert.deepEqual(reference.logs, []);
  assert.deepEqual(
    reference.store.list().map((job) => job.id),
    ['a', 'w'],
  );
  assert.equal(reference.saved.version, LEDGER_VERSION);
  assert.equal(reference.saved.meta.control.global.action, 'pause');
  for (const version of [2, 3, 4, 5, 6]) {
    const { store, logs, saved } = await loadAndSave(fixtureAt(version));
    assert.deepEqual(logs, [], `version ${version} logs nothing`);
    assert.deepEqual(
      store.list().map((job) => job.id),
      ['a', 'w'],
      `version ${version} jobs`,
    );
    assert.deepEqual(saved, reference.saved, `version ${version} is saved like the current version`);
  }
});

test('every version from 2 to LEDGER_VERSION has a schema, so a version bump cannot leave one out', () => {
  for (let version = 2; version <= LEDGER_VERSION; version++)
    assert.ok(LEDGER_SCHEMAS[version], `no schema for ledger version ${version}`);
});

test('a version 4 job that waits for numbers gets an empty waiting_for_local, as before', async () => {
  const { store } = await loadAndSave(fixtureAt(4));
  assert.deepEqual(store.list().find((job) => job.id === 'w').waiting_for_local, []);
});

test('a version 1 ledger is refused with the same message as before', async () => {
  await assert.rejects(
    loadAndSave({ version: 1, jobs: [] }),
    (error) => error.message === 'Invalid job store: no migration from version 1',
  );
});

test('a ledger without a version is read as version 2 and loads to the same state', async () => {
  const reference = await loadAndSave(fixtureAt(2));
  const versionless = await loadAndSave(fixtureAt(undefined));
  assert.deepEqual(versionless.saved, reference.saved);
});

test('one invalid job is dropped and logged while the other jobs still load', async () => {
  const { store, logs, saved } = await loadAndSave({
    version: 7,
    jobs: [job('a', 1), { key: 'no id' }, job('c', 3), { id: '' }],
  });
  assert.deepEqual(
    store
      .list()
      .map((job) => job.id)
      .sort(),
    ['a', 'c'],
  );
  assert.deepEqual(logs, [
    'ledger: dropped an invalid entry of jobs (1)',
    'ledger: dropped an invalid entry of jobs (3)',
  ]);
  assert.deepEqual(saved.jobs.map((job) => job.id).sort(), ['a', 'c']);
});

test('a job with a malformed release proof loads without it and is held, and a valid proof keeps only its five fields', async () => {
  const proof = { repository: repo, issue: 4, label: 'release', login: 'marcel', deliveryId: 'd-1' };
  const { store, logs } = await loadAndSave({
    version: 7,
    jobs: [
      job('bad', 4, { releaseAuthorization: { ...proof, issue: 0 } }),
      job('good', 5, { releaseAuthorization: { ...proof, extra: 'kept?' } }),
    ],
  });
  const bad = store.list().find((job) => job.id === 'bad');
  assert.equal(bad.heldRelease, true);
  assert.equal(Object.hasOwn(bad, 'releaseAuthorization'), false);
  assert.equal(store.list().find((job) => job.id === 'good').heldRelease, true);
  assert.deepEqual(store.list().find((job) => job.id === 'good').releaseAuthorization, proof);
  assert.deepEqual(logs, ['ledger: dropped an invalid entry of release_authorization (0)']);
});

test('a ledger of a newer version is refused with the same message and the file is left as it is', async () => {
  const file = join(dir, 'jobs.json');
  const content = JSON.stringify({ version: LEDGER_VERSION + 1, jobs: [] });
  await writeFile(file, content);
  const store = new JobStore(file, { error() {} });
  await assert.rejects(
    store.load(NOW),
    (error) =>
      error.message ===
      'The ledger ' +
        file +
        ' was written by a newer ForgeHands (version ' +
        (LEDGER_VERSION + 1) +
        ', this one reads up to ' +
        LEDGER_VERSION +
        '). Start the newer release again, or move the file away to start with an empty ledger.',
  );
  assert.equal(await readFile(file, 'utf8'), content);
});

test('a ledger whose job list is not a list is refused at the envelope, as before', async () => {
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify({ version: 7, jobs: 'x' }));
  const store = new JobStore(file, { error() {} });
  // The refusal now names the file and the .bak recovery path, so only the label is compared.
  await assert.rejects(store.load(NOW), (error) => error.message.startsWith('Invalid job store: '));
});

test('the schema of each version accepts a file of that version and rejects a job list that is not a list', () => {
  for (const version of Object.keys(LEDGER_SCHEMAS).map(Number)) {
    assert.equal(LEDGER_SCHEMAS[version].safeParse(fixtureAt(version)).success, true, 'version ' + version);
    assert.equal(ledgerDecoder(version)(fixtureAt(version)).ok, true, 'version ' + version);
    assert.equal(ledgerDecoder(version)({ version, jobs: {} }).ok, false, 'version ' + version);
  }
});

test('a control record whose since is not written as a canonical ISO instant is refused', () => {
  const record = { scope: 'global', action: 'drain', since: '2023-11-14T22:13:20Z', actor: 'marcel', reason: 'r' };
  assert.equal(decodeControlRecord(record).ok, false);
  assert.equal(decodeControlRecord({ ...record, since: '2023-11-14T22:13:20.000Z' }).ok, true);
});

test('a provider block names a head commit exactly when its subject is a pull request', () => {
  const head = 'a'.repeat(40);
  assert.equal(isProviderBlock(validBlock), true);
  assert.equal(isProviderBlock({ ...validBlock, subject: 'pull', head: null }), false);
  assert.equal(isProviderBlock({ ...validBlock, subject: 'pull', head }), true);
  assert.equal(isProviderBlock({ ...validBlock, subject: 'issue', head }), false);
  assert.equal(isProviderBlock({ ...validBlock, number: 0 }), false);
});

test('an invalid clone breaker is left out on load without a log line, and the run starts closed', async () => {
  const content = fixtureAt(7);
  content.meta.clone_breaker = { ...content.meta.clone_breaker, state: 'broken' };
  const { logs, saved } = await loadAndSave(content);
  assert.deepEqual(logs, []);
  assert.equal(saved.meta.clone_breaker, undefined);
});
