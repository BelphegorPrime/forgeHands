// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The ledger file: what JobStore reads, keeps, drops and writes. These tests pin the file format, so that a change to how the ledger is
// loaded or saved shows here first.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { sanitizeAttempt } from '#src/store/attempts.js';
import { projectAudit } from '#src/store/audit.js';
import { AUDIT_DIAGNOSTIC_CODES, AUDIT_DIAGNOSTIC_LIMIT, JobStore, LEDGER_VERSION } from '#src/store/jobs.js';
import { prKey } from '#src/utils/keys.js';

const DAY = 86400000;
const NOW = 1_700_000_000_000;
const OLD = NOW - 31 * DAY;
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
const auditInput = (over = {}) => ({
  sourceKey: { producer: 'forgehands', repository: repo, issue: 1 },
  correlationId: repo + '#1',
  repository: repo,
  issue: 1,
  actor: 'system',
  source: 'forgehands',
  type: 'state',
  outcome: 'observed',
  reasonCode: 'observed',
  occurredAt: NOW,
  ...over,
});
const attempt = (over = {}) => ({
  schemaVersion: 1,
  jobKey: repo + '#1:ai:ready',
  conversationId: 'c1',
  repository: repo,
  issue: 1,
  pullRequest: null,
  route: 'ai:ready',
  profile: 'smart',
  tier: 'smart',
  workflowKind: 'issue',
  workflowStage: 'work',
  round: 0,
  retry: 0,
  queuedAt: null,
  startedAt: NOW - DAY,
  finishedAt: NOW - DAY + 1000,
  terminalReason: null,
  infrastructureKind: null,
  requestedModel: null,
  actualModel: null,
  actualProvider: null,
  tokens: null,
  costAmount: null,
  costCurrency: null,
  reviewVerdict: null,
  ...over,
});

// A version 2 ledger with every collection filled: one entry to keep, one too old (where age counts) and one that is not valid.
function fullLedger() {
  return {
    version: 2,
    jobs: [
      job('a', 1),
      job('old', 2, { created: OLD, finished: OLD }),
      job('active-old', 3, { status: 'waiting', created: OLD, finished: undefined }),
      { key: 'no id' },
    ],
    operator_tickets: {
      [repo + '#9']: { repository: repo, issue: 9, title: 'Need a token', at: NOW },
      bad: { issue: 'x' },
    },
    labels: {
      [repo + '#1']: { labels: ['ai:ready'], seen: NOW },
      [repo + '#2']: { labels: [], seen: OLD },
      bad: { labels: 'x' },
    },
    deleted_in_forge: { [repo + '#1']: NOW, [repo + '#77']: NOW, bad: 'x' },
    gone_checks: { [repo + '#3']: 1, [repo + '#78']: 1, bad: null },
    meta: {
      digest_sent: '2023-11-14',
      unknown: 1,
    },
    dedupe: { 'comment:a': NOW, 'comment:old': OLD, bad: 'x' },
    holds: {
      [repo + '#pr4']: { repository: repo, number: 4, sha: 'abc', since: NOW, merge_after: null },
      bad: { sha: 1 },
    },
    stuck: {
      [repo + '#pr5']: { repository: repo, issue: 5, number: 5, sha: 'def', why: 'rounds', blocked: true },
      bad: { sha: 'x' },
    },
    epic_gaps: {
      [repo + '#6']: { repository: repo, issue: 6, sha: null, at: NOW, replans: 0, human: false },
      bad: { issue: 6 },
    },
    epic_sweeps: {
      [repo + '#7']: { repository: repo, issue: 7, deps: 2, open: [8], last_closed: NOW, checked_at: NOW },
      bad: { issue: 7, last_closed: NOW },
    },
    stalled: {
      [repo + '#8']: { repository: repo, issue: 8, run: 'a', restarts: 1, human: false, at: NOW },
      bad: { issue: 8 },
    },
    merges: [
      { repository: repo, number: 4, branch: 'ai/issue-4', sha: 'abc', merged_at: NOW, two_keys: false },
      { repository: repo, number: 5, branch: 'b', sha: null, merged_at: OLD, two_keys: false },
      { number: 1 },
    ],
    reverts: [
      { repository: repo, number: 4, issue: 4, sha: 'abc', at: NOW },
      { repository: repo, number: 5, issue: 5, sha: 'x', at: OLD },
      null,
    ],
    reruns: [
      { repository: repo, number: 4, sha: 'abc', run_id: 1, at: NOW, state: 'green', event: event(4) },
      { repository: repo, number: 5, sha: 'x', run_id: 2, at: OLD, state: 'red', event: event(5) },
      {},
    ],
    findings: [
      { repository: repo, reason: 'tests', number: 4, sha: 'abc', at: NOW },
      { repository: repo, reason: 'old', number: 5, sha: 'x', at: OLD },
      { reason: 1 },
    ],
    filed_findings: {
      [repo + '|tests']: { repository: repo, reason: 'tests', issue: 40, filed_at: NOW },
      bad: { issue: 'x' },
    },
  };
}

async function roundTrip(content) {
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify(content));
  const store = new JobStore(file, { error() {} });
  await store.load();
  await store.persist(NOW);
  return { store, saved: JSON.parse(await readFile(file, 'utf8')) };
}

beforeEach(async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  dir = await mkdtemp(join(tmpdir(), 'forgehands-ledger-file-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('a version 2 ledger without meta.control stays without control', async () => {
  const { saved } = await roundTrip(fullLedger());
  assert.equal(Object.hasOwn(saved.meta, 'control'), false);
});

test('control keeps valid records and drops invalid siblings', async () => {
  const file = join(dir, 'jobs.json');
  const good = {
    scope: 'global',
    action: 'drain',
    since: '2023-11-14T22:13:20.000Z',
    actor: 'CONTROL_TOKEN',
    reason: 'maintenance',
  };
  const repository = { ...good, scope: 'repository:owner/hello', action: 'pause' };
  const ledger = fullLedger();
  ledger.meta.control = {
    global: good,
    'repository:owner/hello': repository,
    'repository:Owner/hello': { ...good, scope: 'repository:Owner/hello' },
    'route:bad-scope': { ...good, scope: 'route:other' },
    'route:bad-action': { ...good, scope: 'route:bad-action', action: 'stop' },
    'route:bad-since': { ...good, scope: 'route:bad-since', since: 'not-a-date' },
    'route:bad-actor': { ...good, scope: 'route:bad-actor', actor: 2 },
  };
  await writeFile(file, JSON.stringify(ledger));
  const store = new JobStore(file, { error() {} });
  await store.load();
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.meta.control, { global: good, 'repository:owner/hello': repository });
  assert.equal(saved.meta.digest_sent, ledger.meta.digest_sent);
});

test('a version 2 ledger without meta.provider_breakers stays without it', async () => {
  const ledger = fullLedger();
  const { store, saved } = await roundTrip(ledger);
  assert.equal(saved.version, LEDGER_VERSION);
  assert.equal(store.meta.provider_breakers, undefined);
  assert.equal(Object.hasOwn(saved.meta, 'provider_breakers'), false);
  assert.equal(saved.meta.digest_sent, ledger.meta.digest_sent);
  assert.equal(Object.hasOwn(saved.meta, 'e2e'), false);
  // Finished expired jobs and invalid rows are pruned; undefined fields are omitted on disk.
  assert.deepEqual(saved.jobs, JSON.parse(JSON.stringify([ledger.jobs[0], ledger.jobs[2]])));
});

test('provider breakers keep valid records and drop invalid siblings', async () => {
  const standard = {
    state: 'half_open',
    opened_at: NOW - 1000,
    retry_at: NOW,
    trial: { owner: 'job-1', conversation: null, started: NOW, deadline: NOW + 1000 },
    failures: [{ conversation: 'conv-1', at: NOW - 2000 }],
  };
  const open = { ...standard, state: 'open', trial: null };
  const claimed = { ...standard, trial: { ...standard.trial, conversation: 'conv-2' } };
  const economy = { state: 'closed', opened_at: null, retry_at: null, trial: null, failures: [] };
  const ledger = fullLedger();
  ledger.version = 4;
  const valid = { open, standard, claimed, economy, ['__proto__']: open };
  ledger.meta.provider_breakers = {
    open,
    bad_state: { ...open, state: 'bogus' },
    standard,
    broken: { ...standard, failures: [{ conversation: 'conv-2', at: -1 }] },
    bad_failure: { ...open, failures: [{ at: NOW }] },
    claimed,
    economy,
    ['__proto__']: open,
  };

  const file = join(dir, 'jobs.json');
  const errors = [];
  await writeFile(file, JSON.stringify(ledger));
  const store = new JobStore(file, { error: (message) => errors.push(message) });
  await store.load();
  assert.deepEqual({ ...store.meta.provider_breakers }, valid);
  assert.equal(errors.filter((message) => message.includes('meta.provider_breakers')).length, 3);

  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, LEDGER_VERSION);
  assert.deepEqual(Object.keys(saved.meta.provider_breakers), Object.keys(valid));
  assert.deepEqual(saved.meta.provider_breakers, valid);
  assert.equal({}.state, undefined);
  assert.equal(Object.hasOwn(Object.prototype, 'state'), false);
  assert.equal(Object.hasOwn(Object.prototype, 'failures'), false);
  assert.equal(saved.meta.digest_sent, ledger.meta.digest_sent);

  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual({ ...reloaded.meta.provider_breakers }, valid);
});

test('an invalid meta.provider_breakers (not an object) is ignored without touching the rest of meta', async () => {
  for (const invalid of [null, 7, 'unconfigured', []]) {
    const ledger = fullLedger();
    ledger.version = 4;
    ledger.meta.provider_breakers = invalid;
    const { store, saved } = await roundTrip(ledger);
    assert.equal(store.meta.provider_breakers, undefined);
    assert.equal(Object.hasOwn(saved.meta, 'provider_breakers'), false);
    assert.equal(saved.meta.digest_sent, ledger.meta.digest_sent);
    assert.equal(Object.hasOwn(saved.meta, 'e2e'), false);
    assert.ok(saved.jobs.some(({ id }) => id === 'active-old'));
  }
});

test('a version 2 ledger loads every collection, drops invalid and old entries, and is written back in the same shape', async () => {
  const { saved } = await roundTrip(fullLedger());
  assert.equal(saved.version, LEDGER_VERSION);
  assert.deepEqual(
    saved.jobs.map((entry) => entry.id),
    ['a', 'active-old'],
    'an old ended job goes, an old waiting one stays, one without id is dropped',
  );
  assert.deepEqual(Object.keys(saved.operator_tickets), [repo + '#9']);
  assert.deepEqual(Object.keys(saved.labels), [repo + '#1'], 'labels seen more than 30 days ago go');
  assert.deepEqual(
    Object.keys(saved.deleted_in_forge),
    [repo + '#1'],
    'kept only while a job of the ticket is in the ledger',
  );
  assert.deepEqual(Object.keys(saved.gone_checks), [repo + '#3']);
  assert.deepEqual(
    saved.meta,
    {
      digest_sent: '2023-11-14',
    },
    'unknown meta goes',
  );
  assert.deepEqual(Object.keys(saved.dedupe), ['comment:a']);
  assert.deepEqual(Object.keys(saved.holds), [repo + '#pr4'], 'holds are never pruned by age, only invalid ones go');
  assert.deepEqual(Object.keys(saved.stuck), [repo + '#pr5']);
  assert.deepEqual(Object.keys(saved.epic_gaps), [repo + '#6']);
  assert.deepEqual(Object.keys(saved.epic_sweeps), [repo + '#7']);
  assert.deepEqual(Object.keys(saved.stalled), [repo + '#8']);
  assert.deepEqual(
    saved.merges.map((entry) => entry.number),
    [4],
  );
  assert.deepEqual(
    saved.reverts.map((entry) => entry.number),
    [4],
  );
  assert.deepEqual(
    saved.reruns.map((entry) => entry.number),
    [4],
  );
  assert.deepEqual(
    saved.findings.map((entry) => entry.reason),
    ['tests'],
  );
  assert.deepEqual(Object.keys(saved.filed_findings), [repo + '|tests']);
});

test('the ledger file keeps its keys in a fixed order', async () => {
  const { saved, store } = await roundTrip(fullLedger());
  assert.equal(store.hasExhaustionSplit('owner/repo', 7), false);
  assert.deepEqual(Object.keys(saved), [
    'version',
    'jobs',
    'audit',
    'operator_tickets',
    'labels',
    'priority_setters_proven',
    'deleted_in_forge',
    'gone_checks',
    'meta',
    'dedupe',
    'holds',
    'stuck',
    'epic_gaps',
    'epic_sweeps',
    'stalled',
    'merges',
    'reverts',
    'reruns',
    'findings',
    'filed_findings',
    'infra_retries',
    'attempts',
  ]);
});

test('a missing ledger file is an empty ledger, and a file without a job list is refused', async () => {
  const store = new JobStore(join(dir, 'none.json'));
  await store.load();
  assert.equal(store.list().length, 0);
  await writeFile(join(dir, 'broken.json'), JSON.stringify({ version: 2 }));
  await assert.rejects(new JobStore(join(dir, 'broken.json')).load(), /Invalid job store/);
});

test('a ledger file without a version is read as version 2, as before versions were checked', async () => {
  const { version, ...rest } = fullLedger();
  const { saved } = await roundTrip(rest);
  assert.deepEqual(
    saved.jobs.map((entry) => entry.id),
    ['a', 'active-old'],
  );
  assert.equal(saved.version, LEDGER_VERSION);
});

test('orphan_heads is optional and stores only the latest handled head per PR across restarts', async () => {
  const { store, saved } = await roundTrip(fullLedger());
  assert.deepEqual(store.orphanHeads, new Map());
  assert.equal(Object.hasOwn(saved, 'orphan_heads'), false);

  const file = join(dir, 'jobs.json');
  const keyA = prKey(repo.toUpperCase(), 4);
  const keyB = prKey(repo, 7);
  const first = 'a'.repeat(40);
  const next = 'b'.repeat(40);
  const other = 'c'.repeat(64);
  store.orphanHeads.set(keyA, first);
  await store.persist(NOW);
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual(reloaded.orphanHeads, new Map([[keyA, first]]));

  reloaded.orphanHeads.set(keyA, next);
  reloaded.orphanHeads.set(keyB, other);
  await reloaded.persist(NOW);
  const latest = new JobStore(file, { error() {} });
  await latest.load();
  assert.deepEqual(
    latest.orphanHeads,
    new Map([
      [keyA, next],
      [keyB, other],
    ]),
  );
});

test('orphan_heads drops malformed stored values without dropping valid siblings', async () => {
  const valid = { [`${repo}#pr4`]: 'a'.repeat(40), [`${repo}#pr7`]: 'b'.repeat(64) };
  const { store, saved } = await roundTrip({
    ...fullLedger(),
    orphan_heads: {
      ...valid,
      [`${repo}#pr8`]: 'c'.repeat(39),
      [`${repo}#pr9`]: 'g'.repeat(40),
      [`${repo}#pr10`]: 'A'.repeat(40),
      [`${repo}#pr11`]: 123,
    },
  });
  assert.deepEqual(store.orphanHeads, new Map(Object.entries(valid)));
  assert.deepEqual(saved.orphan_heads, valid);
});

test('a ledger written by a newer ForgeHands stops the start with a clear message and is left as it is', async () => {
  const file = join(dir, 'jobs.json');
  const text = JSON.stringify({ ...fullLedger(), version: LEDGER_VERSION + 1 });
  await writeFile(file, text);
  await assert.rejects(
    new JobStore(file).load(),
    new RegExp(
      `written by a newer ForgeHands \\(version ${LEDGER_VERSION + 1}, this one reads up to ${LEDGER_VERSION}\\)`,
    ),
  );
  assert.equal(await readFile(file, 'utf8'), text, 'nothing is written');
  await writeFile(file, JSON.stringify({ ...fullLedger(), version: 'two' }));
  await assert.rejects(new JobStore(file).load(), /Invalid job store: version "two"/);
});

test('every invalid entry dropped on load is logged with its collection and key', async () => {
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify(fullLedger()));
  const lines = [];
  await new JobStore(file, { error: (...args) => lines.push(args.join(' ')) }).load();
  assert.deepEqual(lines.sort(), [
    'ledger: dropped an invalid entry of dedupe (bad)',
    'ledger: dropped an invalid entry of deleted_in_forge (bad)',
    'ledger: dropped an invalid entry of epic_gaps (bad)',
    'ledger: dropped an invalid entry of epic_sweeps (bad)',
    'ledger: dropped an invalid entry of filed_findings (bad)',
    'ledger: dropped an invalid entry of findings (2)',
    'ledger: dropped an invalid entry of gone_checks (bad)',
    'ledger: dropped an invalid entry of holds (bad)',
    'ledger: dropped an invalid entry of jobs (3)',
    'ledger: dropped an invalid entry of labels (bad)',
    'ledger: dropped an invalid entry of merges (2)',
    'ledger: dropped an invalid entry of operator_tickets (bad)',
    'ledger: dropped an invalid entry of reruns (2)',
    'ledger: dropped an invalid entry of reverts (2)',
    'ledger: dropped an invalid entry of stalled (bad)',
    'ledger: dropped an invalid entry of stuck (bad)',
  ]);
});

test('v2 and versionless ledgers migrate to the current version without attempts', async () => {
  for (const content of [fullLedger(), (({ version, ...rest }) => rest)(fullLedger())]) {
    const { store, saved } = await roundTrip(content);
    assert.equal(saved.version, LEDGER_VERSION);
    assert.deepEqual(saved.attempts, []);
    assert.equal(store.riskRecords.size, 0);
    assert.equal(Object.hasOwn(saved, 'risk_records'), false);
    assert.deepEqual(
      saved.jobs.map((entry) => entry.id),
      ['a', 'active-old'],
    );
    assert.deepEqual(
      saved.merges.map((entry) => entry.number),
      [4],
    );
  }
});

test('a version 3 ledger keeps its attempts without inventing risk records on upgrade to version 4', async () => {
  const existingAttempt = attempt();
  const { store, saved } = await roundTrip({ ...fullLedger(), version: 3, attempts: [existingAttempt] });
  assert.equal(saved.version, LEDGER_VERSION);
  assert.deepEqual(saved.attempts, [existingAttempt]);
  assert.equal(store.riskRecords.size, 0);
  assert.equal(Object.hasOwn(saved, 'risk_records'), false);
  assert.deepEqual(store.listDecisions(), []);
  assert.equal(Object.hasOwn(saved, 'decisions'), false);
  assert.equal(Object.hasOwn(saved.meta, 'e2e'), false);
});

const decisionRequest = (id = 'd1') => ({
  id,
  kind: 'retry_handback',
  repository: repo,
  issue: 7,
  branch: 'ai/issue-7',
  head: 'a'.repeat(40),
  evidence: [{ type: 'job', id: 'j1' }],
  scope: 'handback',
  options: [{ id: 'retry', label: 'Retry', consequence: 'Run again' }],
  recommended: 'retry',
  risk: 'low',
  policyVersion: 'p1',
  reason: 'needs a decision',
  provenance: 'test',
  createdAt: new Date(NOW - DAY).toISOString(),
  expiresAt: new Date(NOW + DAY).toISOString(),
});

test('decision writes share the ledger queue and only one update can use a version', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  const create = store.createDecision(decisionRequest(), NOW);
  const persist = store.persist(NOW);
  const duplicate = store.createDecision(decisionRequest(), NOW);
  assert.equal(store.getDecision('d1'), null);
  const created = await create;
  assert.equal(created.ok, true);
  await persist;
  assert.deepEqual(await duplicate, { ok: false, reason: 'exists', current: created.record });
  const [winner, loser] = await Promise.all([
    store.updateDecision('d1', 1, { status: 'expired', continuation: { key: 'wrong', state: 'claimed' } }, NOW),
    store.updateDecision('d1', 1, { status: 'rejected' }, NOW),
  ]);
  assert.equal(winner.ok, true);
  assert.equal(winner.record.version, 2);
  assert.equal(winner.record.status, 'expired');
  assert.deepEqual(winner.record.continuation, { key: 'decision:d1', state: 'claimed' });
  assert.deepEqual(loser, { ok: false, reason: 'stale_version', current: winner.record });
  loser.current.options[0].label = 'corrupted';
  store.listDecisions()[0].evidence[0].id = 'corrupted';
  assert.deepEqual(store.getDecision('d1'), winner.record);
  assert.equal((await store.updateDecision('d1', 2, { status: 'pending' }, NOW)).reason, 'invalid');
});

test('a failed decision create or update leaves committed state unchanged and permits retry', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  // A directory at the destination makes atomic rename fail without relying on process permissions.
  await mkdir(file);
  await assert.rejects(store.createDecision(decisionRequest(), NOW));
  assert.deepEqual(store.listDecisions(), []);
  await rm(file, { recursive: true });
  const created = await store.createDecision(decisionRequest(), NOW);
  assert.equal(created.ok, true);

  const intactLedger = await readFile(file, 'utf8');
  await rm(file);
  await mkdir(file);
  await assert.rejects(store.updateDecision('d1', 1, { status: 'deferred' }, NOW));
  assert.deepEqual(store.getDecision('d1'), created.record);
  await rm(file, { recursive: true });
  await writeFile(file, intactLedger);
  const retried = await store.updateDecision('d1', 1, { status: 'deferred' }, NOW);
  assert.equal(retried.ok, true);
  assert.equal(retried.record.version, 2);
  const reloaded = new JobStore(file);
  await reloaded.load();
  assert.deepEqual(reloaded.getDecision('d1'), retried.record);
});

test('a reload drops malformed decision rows and never frees a stored expired identity', async () => {
  const file = join(dir, 'jobs.json');
  const errors = [];
  const writer = new JobStore(file);
  await writer.createDecision(decisionRequest(), NOW);
  await writer.updateDecision('d1', 1, { status: 'expired' }, NOW + 2 * DAY);
  const content = JSON.parse(await readFile(file, 'utf8'));
  content.decisions.mismatch = content.decisions.d1;
  content.decisions.bad = { id: 'bad' };
  await writeFile(file, JSON.stringify(content));

  const store = new JobStore(file, { error: (message) => errors.push(message) });
  await store.load();
  assert.deepEqual(store.listDecisions(), writer.listDecisions());
  assert.deepEqual(errors, [
    'ledger: dropped an invalid entry of decisions (mismatch)',
    'ledger: dropped an invalid entry of decisions (bad)',
  ]);
  await store.persist(NOW + 100 * DAY);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).decisions), ['d1']);
  const recreate = await store.createDecision(decisionRequest(), NOW + 100 * DAY);
  assert.equal(recreate.reason, 'exists');
  assert.equal(recreate.current.status, 'expired');
});

test('two attempts for one job key with different conversations reload unchanged', async () => {
  const first = attempt();
  const second = attempt({ conversationId: 'c2', startedAt: NOW - 2 * DAY, finishedAt: null });
  const file = join(dir, 'jobs.json');
  await writeFile(
    file,
    JSON.stringify({ ...fullLedger(), version: 3, attempts: [first, second, attempt({ round: 5 })] }),
  );
  const initial = new JobStore(file, { error() {} });
  await initial.load();
  await initial.persist(NOW);
  const store = new JobStore(file, { error() {} });
  await store.load();
  assert.deepEqual(store.attempts, [first, second]);
});

test('a stored attempt with extra fields is saved without them', async () => {
  const store = new JobStore(join(dir, 'jobs.json'), { error() {} });
  await store.load();
  store.attempts.push({ ...attempt(), prompt: 'secret', events: [1], token: 'x' });
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(join(dir, 'jobs.json'), 'utf8'));
  assert.deepEqual(saved.attempts, [attempt()]);
});

test('invalid attempts are dropped on load and logged', async () => {
  const file = join(dir, 'jobs.json');
  await writeFile(
    file,
    JSON.stringify({
      ...fullLedger(),
      version: 3,
      attempts: [
        attempt(),
        'text',
        attempt({ model: 1, requestedModel: 'm'.repeat(129) }),
        attempt({ conversationId: 'c9', schemaVersion: 2 }),
      ],
    }),
  );
  const lines = [];
  const store = new JobStore(file, { error: (...args) => lines.push(args.join(' ')) });
  await store.load();
  assert.equal(store.attempts.length, 1);
  assert.ok(lines.includes('ledger: dropped an invalid entry of attempts (1)'));
  assert.ok(lines.includes('ledger: dropped an invalid entry of attempts (2)'));
  assert.ok(lines.includes('ledger: dropped an invalid entry of attempts (3)'));
});

assert.ok(sanitizeAttempt(attempt()));

test('attempt age pruning uses finish time for terminal attempts and start time for unfinished attempts', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  await store.load();
  store.attempts = [
    attempt({ conversationId: 'old-terminal', startedAt: NOW - 32 * DAY, finishedAt: NOW - 31 * DAY }),
    attempt({ conversationId: 'old-running', startedAt: NOW - 31 * DAY, finishedAt: null }),
    attempt({ conversationId: 'kept-terminal', startedAt: NOW - 40 * DAY, finishedAt: NOW - 29 * DAY }),
    attempt({ conversationId: 'kept-running', startedAt: NOW - 29 * DAY, finishedAt: null }),
  ];
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(
    store.attempts.map((row) => row.conversationId),
    ['kept-terminal', 'kept-running'],
  );
  assert.deepEqual(saved.attempts, store.attempts);
});

test('attempt count pruning keeps the newest 10,000 attempts in order', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  await store.load();
  const records = Array.from({ length: 10_005 }, (_, i) =>
    attempt({ conversationId: 'c' + i, startedAt: NOW - DAY + i, finishedAt: NOW - DAY + i + 1 }),
  );
  store.attempts = records.slice();
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(store.attempts, records.slice(5));
  assert.deepEqual(saved.attempts, records.slice(5));
});

test('attempt count pruning keeps the later record when start times tie', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  await store.load();
  const records = Array.from({ length: 10_001 }, (_, i) => attempt({ conversationId: 't' + i }));
  store.attempts = records.slice();
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(store.attempts, records.slice(1));
  assert.deepEqual(saved.attempts, records.slice(1));
});

test('attempt age retention applies on load of a raw v3 file', async () => {
  const file = join(dir, 'jobs.json');
  const attempts = [
    attempt({ conversationId: 'expired-finished', startedAt: NOW - DAY, finishedAt: NOW - 30 * DAY - 1 }),
    attempt({ conversationId: 'expired-unfinished', startedAt: NOW - 30 * DAY - 1, finishedAt: null }),
    attempt({ conversationId: 'recent-finish-old-start', startedAt: NOW - 60 * DAY, finishedAt: NOW - DAY }),
    attempt({ conversationId: 'recent-unfinished', startedAt: NOW - DAY, finishedAt: null }),
    attempt({ conversationId: 'boundary-finished', startedAt: NOW - 40 * DAY, finishedAt: NOW - 30 * DAY }),
    attempt({ conversationId: 'boundary-unfinished', startedAt: NOW - 30 * DAY, finishedAt: null }),
    attempt({ jobKey: 'k', conversationId: 'dup', startedAt: NOW - 40 * DAY, finishedAt: NOW - 31 * DAY }),
    attempt({ jobKey: 'k', conversationId: 'dup', startedAt: NOW - DAY, finishedAt: null }),
  ];
  await writeFile(file, JSON.stringify({ version: 3, jobs: [], attempts }));
  const store = new JobStore(file, { error() {} });
  await store.load();
  assert.deepEqual(
    store.attempts.map((r) => r.conversationId),
    ['recent-finish-old-start', 'recent-unfinished', 'boundary-finished', 'boundary-unfinished'],
  );
});
test('recordAttempt keeps each conversation and refuses duplicate or invalid starts', async () => {
  const file = join(dir, 'jobs.json');
  const lines = [];
  const store = new JobStore(file, { error: (...args) => lines.push(args.join(' ')) });
  const first = attempt({ finishedAt: null });
  const retry = attempt({ conversationId: 'c2', retry: 1, finishedAt: null });
  store.recordAttempt(first);
  store.recordAttempt(retry);
  store.recordAttempt({ ...first, requestedModel: 'replacement' });
  store.recordAttempt({ ...first, conversationId: 'c3', requestedModel: 'm'.repeat(129) });
  assert.deepEqual(lines, ['ledger: refused an invalid attempt']);
  assert.deepEqual(store.listAttempts(NOW), [first, retry]);
  await store.persist(NOW);
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual(reloaded.listAttempts(NOW), [first, retry]);
});

test('a revert attempt survives ledger reload and can be finished under the same key', async () => {
  const file = join(dir, 'revert-attempt.json');
  const starting = new JobStore(file);
  const revert = attempt({
    jobKey: repo.toLowerCase() + '!pr42:main:red:0123abcd',
    finishedAt: null,
    terminalReason: null,
  });
  starting.recordAttempt(revert);
  await starting.persist(NOW);

  const resumed = new JobStore(file);
  await resumed.load();
  assert.deepEqual(resumed.listAttempts(NOW), [revert]);
  const finish = { finishedAt: NOW, terminalReason: 'finished' };
  resumed.updateAttempt(revert.jobKey, revert.conversationId, finish);
  await resumed.persist(NOW);

  const completed = new JobStore(file);
  await completed.load();
  assert.deepEqual(completed.listAttempts(NOW), [{ ...revert, ...finish }]);
});

test('updateAttempt applies only valid allowed fields to the exact attempt and preserves its first terminal write and verdict', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  const first = attempt({ finishedAt: null });
  const retry = attempt({ conversationId: 'c2', finishedAt: null, retry: 1 });
  const otherJob = attempt({ jobKey: repo + '#2:ai:ready', finishedAt: null });
  for (const row of [first, retry, otherJob]) store.recordAttempt(row);
  const update = (patch) => store.updateAttempt(first.jobKey, first.conversationId, patch);
  store.updateAttempt(first.jobKey, 'unknown', { finishedAt: NOW });
  store.updateAttempt('unknown', first.conversationId, { finishedAt: NOW });
  update({ requestedModel: 'm'.repeat(129), finishedAt: NOW });
  assert.deepEqual(store.listAttempts(NOW), [first, retry, otherJob]);

  const usage = {
    tokens: { prompt: 10, completion: 20, cache_read: 0, cache_write: 0, reasoning: 0 },
    costAmount: 0,
    costCurrency: 'USD',
  };
  const reported = { ...usage, requestedModel: 'requested', actualProvider: 'provider' };
  update({ ...reported, schemaVersion: 42, jobKey: 'new-job', conversationId: 'new-id', startedAt: 0, retry: 9 });
  update({ tokens: null, costAmount: null, costCurrency: undefined, requestedModel: null, actualProvider: null });
  assert.deepEqual(store.listAttempts(NOW), [{ ...first, ...reported }, retry, otherJob]);

  const terminal = { finishedAt: NOW - 1000, terminalReason: 'failed', infrastructureKind: 'provider' };
  update(terminal);
  update({
    finishedAt: NOW,
    terminalReason: 'done',
    infrastructureKind: 'clone',
    tokens: { ...usage.tokens, prompt: 50 },
    costAmount: 2,
    costCurrency: 'EUR',
  });
  update({ terminalReason: 'done', costAmount: 3, actualModel: 'actual', reviewVerdict: 'approved' });
  update({
    requestedModel: 'different',
    actualModel: null,
    actualProvider: undefined,
    reviewVerdict: 'changes_requested',
  });
  const expected = [
    { ...first, ...reported, ...terminal, actualModel: 'actual', reviewVerdict: 'approved' },
    retry,
    otherJob,
  ];
  assert.deepEqual(store.listAttempts(NOW), expected);
  await store.persist(NOW);
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual(reloaded.listAttempts(NOW), expected);
});

test('listAttempts returns retained copies in insertion order without pruning the store', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  const tokens = { prompt: 10, completion: 20, cache_read: 0, cache_write: 0, reasoning: 0 };
  const records = Array.from({ length: 10_001 }, (_, i) => attempt({ conversationId: 't' + i, tokens: { ...tokens } }));
  const expired = attempt({ conversationId: 'expired', startedAt: OLD, finishedAt: null });
  const original = [records[0], expired, ...records.slice(1)];
  store.attempts = original;
  const listed = store.listAttempts(NOW);
  assert.deepEqual(listed, records.slice(1));
  assert.equal(store.attempts, original);
  assert.equal(store.attempts.length, 10_002);
  listed[0].conversationId = 'mutated';
  listed[0].tokens.prompt = 99;
  assert.equal(store.attempts[2].conversationId, 't1');
  assert.equal(store.attempts[2].tokens.prompt, 10);
  await store.persist(NOW);
  assert.deepEqual(store.attempts, records.slice(1));
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual(reloaded.listAttempts(NOW), records.slice(1));
});
test('attempt count cap applies on load of a raw v3 file', async () => {
  const attempts = Array.from({ length: 10_002 }, (_, index) =>
    attempt({ conversationId: 'c' + index, startedAt: NOW - DAY + index, finishedAt: null }),
  );
  attempts[5000].startedAt = NOW - 10 * DAY;
  attempts[100].startedAt = NOW - 5 * DAY;
  attempts[9000].startedAt = NOW - 5 * DAY;
  await writeFile(join(dir, 'jobs.json'), JSON.stringify({ version: 3, jobs: [], attempts }));
  const store = new JobStore(join(dir, 'jobs.json'), { error() {} });
  await store.load();
  assert.equal(store.attempts.length, 10_000);
  assert.deepEqual(
    store.attempts.map((record) => record.conversationId),
    attempts.filter((_, index) => index !== 5000 && index !== 100).map((record) => record.conversationId),
  );
});

// Review-round snapshots: the optional blockingFindings / firstHead on `previous` (legacy records have neither).
const reviewRound = (id, previousOver = {}) => ({
  at: NOW,
  seen: [id],
  previous: { id, head: 'abc', source: 'review', fingerprint: 'def', keys: ['key-one'], ...previousOver },
});
async function loadRounds(rounds) {
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify({ version: 3, jobs: [], review_rounds: rounds }));
  const store = new JobStore(file, { error() {} });
  await store.load();
  return { store, file };
}

test('legacy review round previous loads without blockingFindings or firstHead', async () => {
  const key = repo + '#pr10';
  const { store } = await loadRounds({ [key]: reviewRound('prev-legacy') });
  const previous = store.reviewRounds.get(key).previous;
  assert.equal('blockingFindings' in previous, false);
  assert.equal('firstHead' in previous, false);
});

test('review round previous blockingFindings and firstHead round-trip in order', async () => {
  const key = repo + '#pr11';
  const record = reviewRound('prev-2', { blockingFindings: ['line one', 'line two'], firstHead: 'abc' });
  const { store, file } = await loadRounds({ [key]: record });
  assert.deepEqual(store.reviewRounds.get(key), record);
  await store.persist(NOW);
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual(reloaded.reviewRounds.get(key), record);
  assert.deepEqual(reloaded.reviewRounds.get(key).previous.blockingFindings, ['line one', 'line two']);
});

test('review round previous with empty blockingFindings round-trips as []', async () => {
  const key = repo + '#pr12';
  const record = reviewRound('prev-3', { blockingFindings: [] });
  const { store, file } = await loadRounds({ [key]: record });
  await store.persist(NOW);
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual(reloaded.reviewRounds.get(key), record);
  assert.equal('blockingFindings' in reloaded.reviewRounds.get(key).previous, true);
  assert.deepEqual(reloaded.reviewRounds.get(key).previous.blockingFindings, []);
});

test('invalid review round snapshot fields drop the record, a valid neighbour survives', async () => {
  const goodKey = repo + '#pr13';
  const good = reviewRound('prev-good', { blockingFindings: ['ok'], firstHead: 'abc' });
  const invalids = [
    { blockingFindings: Array.from({ length: 65 }, (_, i) => 'line ' + i) },
    { blockingFindings: ['x'.repeat(2049)] },
    { blockingFindings: ['ok', 7] },
    { firstHead: 'a'.repeat(65) },
    { firstHead: 5 },
  ];
  for (const [index, previousOver] of invalids.entries()) {
    const badKey = repo + '#pr1' + (4 + index);
    const { store } = await loadRounds({ [goodKey]: good, [badKey]: reviewRound('prev-bad-' + index, previousOver) });
    assert.equal(store.reviewRounds.has(badKey), false, 'invalid case ' + index);
    assert.deepEqual(store.reviewRounds.get(goodKey), good);
  }
});

test('review round snapshot boundary values load fine', async () => {
  const cases = [
    { blockingFindings: Array.from({ length: 64 }, (_, i) => 'line ' + i) },
    { blockingFindings: ['x'.repeat(2048)] },
    { firstHead: 'a'.repeat(64) },
  ];
  const rounds = Object.fromEntries(
    cases.map((previousOver, index) => [repo + '#pr2' + index, reviewRound('prev-boundary-' + index, previousOver)]),
  );
  const { store } = await loadRounds(rounds);
  assert.equal(store.reviewRounds.size, 3);
  for (const key of Object.keys(rounds)) assert.deepEqual(store.reviewRounds.get(key), rounds[key]);
});

test('canonical exhaustion split markers persist through a real ledger file round trip', async () => {
  const file = join(dir, 'jobs.json');
  const errors: string[] = [];
  await writeFile(
    file,
    JSON.stringify({
      version: 2,
      jobs: [],
      exhaustion_splits: {
        'owner/repo#7': true,
        'Owner/repo#7': true,
        'owner/repo#07': true,
        'owner/repo#1e1': true,
        'owner/repo#0': true,
        'owner/repo#9007199254740992': true,
        'owner//repo#7': true,
        'owner/repo#7\n': true,
        'owner/repo#8': false,
        'owner/repo#9': 1,
        'owner/repo#10': 'true',
      },
    }),
  );
  const store = new JobStore(file, { error: (message) => errors.push(message) });
  await store.load();
  assert.equal(store.hasExhaustionSplit('OwNeR/RePo', 7), true);
  assert.equal(store.hasExhaustionSplit('owner//repo', 7), false);
  assert.equal(store.hasExhaustionSplit('other/repo', 7), false);
  assert.deepEqual(errors, [
    'ledger: dropped an invalid entry of exhaustion_splits (Owner/repo#7)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#07)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#1e1)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#0)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#9007199254740992)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner//repo#7)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#7\n)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#8)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#9)',
    'ledger: dropped an invalid entry of exhaustion_splits (owner/repo#10)',
  ]);
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.exhaustion_splits, { 'owner/repo#7': true });
  const keys = Object.keys(saved);
  assert.equal(keys[keys.indexOf('attempts') + 1], 'exhaustion_splits');
});

test('recorded exhaustion split survives pruning an expired job and restart', async () => {
  const file = join(dir, 'jobs.json');
  await writeFile(
    file,
    JSON.stringify({
      version: 3,
      jobs: [
        job('expired', 7, {
          created: OLD,
          finished: OLD,
          repository: 'owner/hello',
          event: { ...event(7), repository: { full_name: 'owner/hello' } },
        }),
      ],
    }),
  );
  const store = new JobStore(file);
  await store.load();
  assert.equal(store.jobs.has('expired'), true);

  store.recordExhaustionSplit('Owner/Hello', 7);
  store.recordExhaustionSplit('owner/hello', 7);
  store.recordExhaustionSplit('bad//repo', 7);
  store.recordExhaustionSplit('owner/hello', Number.MAX_SAFE_INTEGER + 1);
  assert.equal(store.hasExhaustionSplit('OWNER/HELLO', 7), true);
  assert.equal(store.hasExhaustionSplit('owner/other', 7), false);

  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.exhaustion_splits, { 'owner/hello#7': true });
  assert.equal(
    saved.jobs.some((entry) => entry.id === 'expired'),
    false,
  );

  const reloaded = new JobStore(file);
  await reloaded.load();
  assert.equal(reloaded.jobs.has('expired'), false);
  assert.equal(reloaded.hasExhaustionSplit('Owner/Hello', 7), true);
});

test('exhaustion split lookup matches canonical in-memory markers', () => {
  const store = new JobStore(join(dir, 'jobs.json'));
  assert.equal(store.hasExhaustionSplit('OwNeR/RePo', 7), false);
  store.exhaustionSplits.set('owner/repo#7', true);
  assert.equal(store.hasExhaustionSplit('OwNeR/RePo', 7), true);
  store.exhaustionSplits.set('owner/repo#9007199254740991', true);
  assert.equal(store.hasExhaustionSplit('OwNeR/RePo', Number.MAX_SAFE_INTEGER), true);
  assert.equal(store.hasExhaustionSplit('owner/other', 7), false);
});

test('exhaustion split lookup rejects malformed inputs even when seeded', () => {
  const store = new JobStore(join(dir, 'jobs.json'));
  store.exhaustionSplits.set('owner/repo#7', true);
  const malformedRepos = [
    '/repo',
    'owner/',
    'owner//repo',
    'ow#ner/repo',
    'own er/repo',
    'owner/repo\n',
    './repo',
    '../repo',
    'owner/.',
    'owner/..',
  ];
  for (const repository of malformedRepos) {
    store.exhaustionSplits.set(`${repository}#7`, true);
    assert.equal(store.hasExhaustionSplit(repository, 7), false, 'malformed repo: ' + repository);
  }
  assert.equal(store.hasExhaustionSplit('owner/repo', 7), true, 'control owner/repo#7');
  const malformedNumbers = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
  for (const number of malformedNumbers) {
    store.exhaustionSplits.set(`owner/repo#${number}`, true);
    assert.equal(store.hasExhaustionSplit('owner/repo', number), false, 'malformed number: ' + number);
  }
});

const scopeRequest = (over = {}) => ({
  jobId: 'worker',
  paths: ['src/Foo.ts', 'src/foo.ts'],
  phase: 'pending',
  ...over,
});

test('legacy ledgers still omit an empty scope-request collection', async () => {
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify({ version: 3, jobs: [] }));
  const store = new JobStore(file);
  await store.load();
  assert.equal(store.scopeRequests.size, 0);
  await store.persist(NOW);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'scope_requests'), false);
});

test('scope-request phases round-trip without unrecognized or malformed records', async () => {
  const file = join(dir, 'jobs.json');
  const valid = Object.fromEntries(
    ['pending', 'planning', 'extended', 'blocked'].flatMap((phase, i) => [
      [repo + '#' + (i * 2 + 1), scopeRequest({ phase })],
      [repo + '#' + (i * 2 + 2), scopeRequest({ phase, plannerJobId: 'planner', restartJobId: 'restart' })],
    ]),
  );
  const invalidRecords = [
    { jobId: ' ' },
    { plannerJobId: '' },
    { restartJobId: 42 },
    { phase: 'unknown' },
    { paths: ['src/../file.ts'] },
    { paths: ['src/.git/config'] },
    { paths: ['/file.ts'] },
    { paths: ['src\\file.ts'] },
    { paths: ['src/file.ts', 'src/file.ts'] },
    { paths: Array.from({ length: 21 }, (_, i) => 'src/file' + i + '.ts') },
  ];
  const scope_requests = {
    ...Object.fromEntries(
      Object.entries(valid).map(([key, value]) => [key, { ...value, reason: 'omit', comment: 'omit' }]),
    ),
    ...Object.fromEntries(invalidRecords.map((over, i) => [repo + '#' + (i + 30), scopeRequest(over)])),
    [repo + '#03']: scopeRequest(),
    [repo + '#pr4']: scopeRequest(),
    ['OWNER/HELLO#50']: scopeRequest(),
  };
  await writeFile(file, JSON.stringify({ version: 3, jobs: [], scope_requests }));
  const store = new JobStore(file);
  await store.load();
  assert.deepEqual(Object.fromEntries(store.scopeRequests), valid);
  Object.assign(store.scopeRequests.get(repo + '#1'), { extra: 'omit on save' });
  await store.persist(NOW);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).scope_requests, valid);
  const reloaded = new JobStore(file);
  await reloaded.load();
  assert.deepEqual(Object.fromEntries(reloaded.scopeRequests), valid);
});

test('retention pins only pending or planning origins and releases them on confirmed closure or deletion', async () => {
  const file = join(dir, 'jobs.json');
  const expiredJob = (id, number) => job(id, number, { created: OLD, finished: OLD });
  const requests = {
    [repo + '#1']: scopeRequest({ jobId: 'pending-worker', plannerJobId: 'planner', restartJobId: 'restart' }),
    [repo + '#2']: scopeRequest({ jobId: 'planning-worker', phase: 'planning' }),
    [repo + '#3']: scopeRequest({ jobId: 'extended-worker', phase: 'extended' }),
    [repo + '#4']: scopeRequest({ jobId: 'blocked-worker', phase: 'blocked' }),
    [repo + '#5']: scopeRequest({ jobId: 'missing-worker' }),
  };
  await writeFile(
    file,
    JSON.stringify({
      version: 3,
      jobs: [
        expiredJob('pending-worker', 1),
        expiredJob('planner', 1),
        expiredJob('restart', 1),
        expiredJob('planning-worker', 2),
        expiredJob('extended-worker', 3),
        expiredJob('blocked-worker', 4),
        expiredJob('unrelated', 6),
      ],
      scope_requests: requests,
    }),
  );
  const store = new JobStore(file);
  await store.load();
  await store.persist(NOW);
  const reloaded = new JobStore(file);
  await reloaded.load();
  assert.deepEqual(
    reloaded.list().map(({ id }) => id),
    ['pending-worker', 'planning-worker'],
  );
  assert.deepEqual(Object.fromEntries(reloaded.scopeRequests), requests);
  assert.equal(reloaded.markClosed('OWNER/HELLO#pr1'), false);
  assert.equal(reloaded.scopeRequests.has(repo + '#1'), true);
  assert.equal(reloaded.markClosed('OWNER/HELLO#1'), true);
  assert.equal(reloaded.markClosed('OWNER/HELLO#5'), true);
  assert.equal(reloaded.markClosed('OWNER/HELLO#5'), false);
  assert.equal(reloaded.markDeletedInForge('OWNER/HELLO#2', NOW), 0);
  await reloaded.persist(NOW);
  const after = new JobStore(file);
  await after.load();
  assert.deepEqual(after.list(), []);
  assert.deepEqual(Object.fromEntries(after.scopeRequests), {
    [repo + '#3']: requests[repo + '#3'],
    [repo + '#4']: requests[repo + '#4'],
  });
});

// meta.e2e belonged to the removed end-to-end suite: an older file still loads, whatever the record holds, and the field is dropped on save.
test('a ledger with a removed E2E record still loads, and the record is not written back', async () => {
  const ledger = fullLedger();
  ledger.meta.e2e = { running: { version: '0.9.0' }, interrupted: { interrupted: -1 } };
  const { store, saved } = await roundTrip(ledger);
  assert.equal(saved.version, LEDGER_VERSION);
  assert.equal(Object.hasOwn(store.meta, 'e2e'), false);
  assert.equal(Object.hasOwn(saved.meta, 'e2e'), false);
  assert.equal(saved.meta.digest_sent, ledger.meta.digest_sent);
});

test('a version 4 ledger gets an empty waiting_for_local on a job that waits for bare numbers, and keeps one that has it', async () => {
  const base = {
    status: 'waiting',
    label: 'ai:ready',
    created: NOW - 10,
    attempts: 0,
    event: { repository: { full_name: 'owner/hello' }, issue: { number: 1, title: 't' } },
  };
  const { store, saved } = await roundTrip({
    version: 4,
    jobs: [
      { ...base, id: 'a', key: 'owner/hello#1:ai:ready', waiting_for: [5] },
      { ...base, id: 'b', key: 'owner/hello#2:ai:ready', waiting_for: [6], waiting_for_local: [6] },
      { ...base, id: 'c', key: 'owner/hello#3:ai:ready' },
    ],
  });
  const byKey = Object.fromEntries(store.list().map((entry) => [entry.key, entry]));
  assert.deepEqual(byKey['owner/hello#1:ai:ready'].waiting_for_local, []);
  assert.deepEqual(byKey['owner/hello#2:ai:ready'].waiting_for_local, [6]);
  assert.equal(byKey['owner/hello#3:ai:ready'].waiting_for_local, undefined);
  assert.equal(saved.version, LEDGER_VERSION);
});

test('audit records and jobs share one ledger commit', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  await store.load();
  assert.deepEqual(store.auditSnapshot(), {
    events: [],
    gaps: [],
    retainedFromSequence: 1,
    highWaterSequence: 0,
  });
  const staged = store.recordAudit(auditInput());
  assert.ok(staged);
  assert.equal(staged.sequence, 1);
  store.jobs.set('a', job('a', 1));
  await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(store.auditSnapshot().events, [], 'a staged record is not committed before a write');

  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(
    saved.jobs.map((entry) => entry.id),
    ['a'],
  );
  // The committed record is the staged one plus its chain link, which is checked here and then removed for the comparison.
  const committed = saved.audit.events[0];
  assert.equal(committed.chainPrevious, '0'.repeat(64));
  assert.match(committed.chainHash, /^[0-9a-f]{64}$/);
  delete committed.chainPrevious;
  delete committed.chainHash;
  assert.deepEqual([committed], [JSON.parse(JSON.stringify(staged))]);
  assert.equal(saved.audit.highWaterSequence, 1);
  assert.equal(saved.audit.retainedFromSequence, 1);

  const snapshot = store.auditSnapshot();
  assert.deepEqual(
    snapshot.events.map((entry) => entry.sequence),
    [1],
  );
  assert.equal(snapshot.highWaterSequence, 1);
});

test('an audit record staged during a write waits for the next commit', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  await store.persist(NOW);
  const first = store.recordAudit(auditInput());
  assert.ok(first);
  const write = store.persist(NOW);
  await new Promise((resolve) => setImmediate(resolve));
  const second = store.recordAudit(auditInput({ type: 'dispatch' }));
  assert.ok(second);
  assert.equal(second.sequence, 2);
  await write;

  let saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(
    saved.audit.events.map((entry) => entry.sequence),
    [1],
  );
  assert.deepEqual(
    store.auditSnapshot().events.map((entry) => entry.sequence),
    [1],
  );

  await store.persist(NOW);
  saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(
    saved.audit.events.map((entry) => entry.sequence),
    [1, 2],
  );
  assert.deepEqual(
    store.auditSnapshot().events.map((entry) => entry.sequence),
    [1, 2],
  );
});

test('audit duplicates in committed and pending records take no sequence, and reload dedupes', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  const first = store.recordAudit(auditInput());
  assert.ok(first);
  assert.equal(store.recordAudit(auditInput({ occurredAt: NOW + 1000 })), null);
  assert.equal(store.recordAudit(auditInput()), null);
  const second = store.recordAudit(auditInput({ type: 'dispatch' }));
  assert.ok(second);
  assert.equal(second.sequence, 2);
  assert.deepEqual(
    store.auditDiagnostics().map((diagnostic) => diagnostic.code),
    ['duplicate_event', 'duplicate_event'],
  );

  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(
    saved.audit.events.map((entry) => entry.sequence),
    [1, 2],
  );
  assert.notEqual(saved.audit.events[0].eventId, saved.audit.events[1].eventId);

  const reloaded = new JobStore(file);
  await reloaded.load();
  assert.equal(reloaded.recordAudit(auditInput()), null);
  assert.ok(reloaded.auditDiagnostics().some((diagnostic) => diagnostic.code === 'duplicate_event'));
  assert.deepEqual(
    reloaded.auditSnapshot().events.map((entry) => entry.sequence),
    [1, 2],
  );
});

test('audit snapshots and staged returns are defensive copies, and diagnostics stay bounded and safe', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  const input = auditInput({
    sourceKey: { producer: 'forgejo', repository: repo, pullRequest: 4, review: 9 },
    correlationId: repo + '#pr4',
    pullRequest: 4,
    type: 'review',
    outcome: 'accepted',
    reasonCode: 'accepted',
    evidence: [{ kind: 'review', id: 9 }],
    scope: { kind: 'repository', repository: repo },
  });
  const staged = store.recordAudit(input);
  assert.ok(staged);
  staged.evidence[0].id = 999;
  staged.scope.repository = 'evil/repo';
  await store.persist(NOW);

  const snapshot = store.auditSnapshot();
  assert.equal(snapshot.events[0].evidence[0].id, 9);
  assert.deepEqual(snapshot.events[0].scope, { kind: 'repository', repository: repo });
  snapshot.events[0].evidence[0].id = 1;
  snapshot.events[0].scope.repository = 'other/repo';
  snapshot.gaps.push({ kind: 'legacy' });
  snapshot.events.push({ ...snapshot.events[0], sequence: 2 });

  const again = store.auditSnapshot();
  assert.equal(again.events.length, 1);
  assert.equal(again.events[0].evidence[0].id, 9);
  assert.deepEqual(again.events[0].scope, { kind: 'repository', repository: repo });
  assert.deepEqual(again.gaps, []);

  for (let index = 0; index < AUDIT_DIAGNOSTIC_LIMIT + 25; index += 1) store.recordAudit({});
  store.noteAuditGap({ kind: 'not-a-kind', correlationId: 'CANARY-gap-text' });
  assert.equal(store.auditDiagnostics().length, AUDIT_DIAGNOSTIC_LIMIT);
  assert.ok(
    store.auditDiagnostics().every((diagnostic) => AUDIT_DIAGNOSTIC_CODES.includes(diagnostic.code)),
    'diagnostics carry only the closed safe codes',
  );
  assert.deepEqual(store.auditSnapshot(), again, 'diagnostics never change the committed snapshot');
});

test('an older ledger gets an empty audit timeline with a legacy gap, a missing file starts fresh', async () => {
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify({ version: LEDGER_VERSION - 1, jobs: [job('a', 1)] }));
  const store = new JobStore(file);
  await store.load();
  assert.deepEqual(store.auditSnapshot(), {
    events: [],
    gaps: [{ kind: 'legacy' }],
    retainedFromSequence: 1,
    highWaterSequence: 0,
  });
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, LEDGER_VERSION);
  assert.deepEqual(saved.audit, {
    events: [],
    gaps: [{ kind: 'legacy' }],
    retainedFromSequence: 1,
    highWaterSequence: 0,
  });
  assert.deepEqual(
    saved.jobs.map((entry) => entry.id),
    ['a'],
  );

  const fresh = new JobStore(join(dir, 'fresh.json'));
  await fresh.load();
  assert.deepEqual(fresh.auditSnapshot(), {
    events: [],
    gaps: [],
    retainedFromSequence: 1,
    highWaterSequence: 0,
  });
});

test('malformed and unsupported audit rows leave valid jobs, keep high water and never persist canaries', async () => {
  const file = join(dir, 'jobs.json');
  const canary = 'CANARY-9f14-private text';
  const validOne = projectAudit(auditInput(), 1);
  const validThree = projectAudit(auditInput({ type: 'dispatch' }), 3);
  assert.ok(validOne && validThree);
  await writeFile(
    file,
    JSON.stringify({
      version: LEDGER_VERSION,
      jobs: [job('a', 1)],
      audit: {
        events: [
          validOne,
          validThree,
          { schemaVersion: 2, eventId: 'f'.repeat(64), sequence: 2, title: canary },
          { schemaVersion: 1, eventId: 'not-a-digest', sequence: 2, note: canary },
        ],
        gaps: [
          { kind: 'legacy' },
          { kind: 'not-a-kind', note: canary },
          { kind: 'corrupt_record', sequence: 4, note: canary },
        ],
        retainedFromSequence: 1,
        highWaterSequence: 5,
      },
    }),
  );

  const store = new JobStore(file, { error() {} });
  await store.load();
  assert.deepEqual(
    store.list().map((entry) => entry.id),
    ['a'],
    'a bad audit row does not block good jobs',
  );
  const snapshot = store.auditSnapshot();
  assert.deepEqual(
    snapshot.events.map((entry) => entry.sequence),
    [1, 3],
  );
  assert.equal(snapshot.retainedFromSequence, 1);
  assert.equal(snapshot.highWaterSequence, 5, 'a valid stored high water survives partial corruption');
  const kinds = snapshot.gaps.map((gap) => gap.kind);
  assert.equal(kinds.filter((kind) => kind === 'unsupported_record').length, 1);
  assert.equal(kinds.filter((kind) => kind === 'corrupt_record').length, 3);
  assert.ok(kinds.includes('legacy'));
  assert.deepEqual(
    snapshot.gaps.find((gap) => gap.sequence === 4),
    { kind: 'corrupt_record', sequence: 4 },
    'unknown fields are dropped rather than persisted',
  );
  const codes = store.auditDiagnostics().map((diagnostic) => diagnostic.code);
  assert.ok(codes.includes('load_unsupported'));
  assert.ok(codes.includes('load_corrupt'));
  assert.ok(codes.every((code) => AUDIT_DIAGNOSTIC_CODES.includes(code)));

  await store.persist(NOW);
  const text = await readFile(file, 'utf8');
  assert.ok(!text.includes('CANARY'), 'no canary reaches the committed bytes');
  const saved = JSON.parse(text);
  assert.deepEqual(
    saved.jobs.map((entry) => entry.id),
    ['a'],
  );
  assert.deepEqual(
    saved.audit.events.map((entry) => entry.sequence),
    [1, 3],
  );
  assert.equal(saved.audit.highWaterSequence, 5);
  assert.equal(saved.audit.retainedFromSequence, 1);
});

test('a failed audit and job commit stays retryable, stays out of the snapshot, and recovers with a safe gap', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  const staged = store.recordAudit(auditInput());
  assert.ok(staged);
  store.jobs.set('a', job('a', 1));
  // A directory at the destination makes the atomic rename fail without relying on process permissions.
  await mkdir(file);
  await assert.rejects(store.persist(NOW));
  assert.deepEqual(
    store.auditSnapshot(),
    {
      events: [],
      gaps: [],
      retainedFromSequence: 1,
      highWaterSequence: 0,
    },
    'failed data is never claimed as committed',
  );
  assert.deepEqual(
    store.auditDiagnostics().map((diagnostic) => diagnostic.code),
    ['write_failed'],
  );

  await rm(file, { recursive: true });
  await store.persist(NOW);
  const snapshot = store.auditSnapshot();
  assert.deepEqual(
    snapshot.events.map((entry) => entry.sequence),
    [1],
  );
  assert.deepEqual(snapshot.gaps, [{ kind: 'write_failed' }]);
  assert.equal(snapshot.highWaterSequence, 1);

  const text = await readFile(file, 'utf8');
  const saved = JSON.parse(text);
  assert.deepEqual(
    saved.jobs.map((entry) => entry.id),
    ['a'],
  );
  assert.deepEqual(
    saved.audit.events.map((entry) => entry.sequence),
    [1],
  );
  assert.deepEqual(saved.audit.gaps, [{ kind: 'write_failed' }]);
  assert.ok(!text.includes('sourceKey'));

  const reloaded = new JobStore(file);
  await reloaded.load();
  assert.deepEqual(reloaded.auditSnapshot(), snapshot);
  assert.deepEqual(
    reloaded.list().map((entry) => entry.id),
    ['a'],
  );
});

test('repeated saves never duplicate a retained audit record', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  const staged = store.recordAudit(auditInput());
  assert.ok(staged);
  await Promise.all([store.persist(NOW), store.persist(NOW)]);
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(
    saved.audit.events.map((entry) => entry.sequence),
    [1],
  );
  assert.equal(new Set(saved.audit.events.map((entry) => entry.eventId)).size, 1);

  const reloaded = new JobStore(file);
  await reloaded.load();
  assert.deepEqual(
    reloaded.auditSnapshot().events.map((entry) => entry.sequence),
    [1],
  );
});

test('a large audit batch commits without exceeding the argument limit', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  // More gaps than a single `push(...items)` call can take as arguments.
  const count = 150_000;
  for (let index = 0; index < count; index++) store.noteAuditGap({ kind: 'legacy' });

  await store.persist(NOW);

  const snapshot = store.auditSnapshot();
  assert.equal(snapshot.gaps.length, 256, 'the committed snapshot keeps only the newest bounded gaps');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.audit.gaps.length, 256);
  assert.deepEqual(saved.audit.gaps, snapshot.gaps, 'disk and snapshot agree after a large commit');
});

test('a version 7 ledger keeps a legacy release deployment without inventing artifact evidence', async () => {
  const key = 'a'.repeat(64);
  const legacy = {
    state: 'deployment_proposed',
    repository: 'owner/hello',
    tag: 'v1.2.0',
    commitSha: 'b'.repeat(40),
    updatedAt: NOW,
    pullRequest: 7,
    deployment: { repository: 'team/infra', pullRequest: 40 },
  };
  const ledger = { ...fullLedger(), version: 7, meta: { ...fullLedger().meta, release_tickets: { [key]: legacy } } };
  const { saved } = await roundTrip(ledger);
  assert.equal(saved.version, LEDGER_VERSION);
  assert.deepEqual(saved.meta.release_tickets[key], legacy);
  assert.equal(Object.hasOwn(saved.meta.release_tickets[key].deployment, 'artifactIdentity'), false);
  const reloaded = new JobStore(join(dir, 'jobs.json'), { error() {} });
  await reloaded.load();
  assert.deepEqual(reloaded.meta.release_tickets[key], legacy);
});

test('release ticket deployment evidence survives reload while malformed evidence drops only its row', async () => {
  const file = join(dir, 'jobs.json');
  const key = (char) => char.repeat(64);
  const base = {
    state: 'deployment_proposed',
    repository: 'owner/hello',
    tag: 'v1.2.0',
    commitSha: 'b'.repeat(40),
    updatedAt: NOW,
    pullRequest: 7,
  };
  const identity = 'ghcr.io/team/app@sha256:' + 'c'.repeat(64);
  const rows = {
    [key('1')]: { ...base, deployment: { repository: 'team/infra', pullRequest: 40, artifactIdentity: identity } },
    [key('2')]: {
      ...base,
      deployment: {
        repository: 'team/infra',
        pullRequest: 41,
        artifactIdentity: '@team/app@1.2.0 (' + 'sha512-' + 'A'.repeat(86) + '==)',
        observation: { mergeSha: 'd'.repeat(40), state: 'deployment_succeeded' },
      },
    },
    [key('3')]: {
      ...base,
      deployment: {
        repository: 'team/infra',
        pullRequest: 42,
        observation: { mergeSha: 'd'.repeat(40), state: 'configuration_merged' },
      },
    },
    [key('4')]: {
      ...base,
      deployment: {
        repository: 'team/infra',
        pullRequest: 43,
        observation: { mergeSha: 'd'.repeat(40), state: 'deployment_failed' },
      },
    },
    [key('5')]: { ...base, deployment: { repository: 'team/infra', pullRequest: 44, artifactIdentity: 42 } },
    [key('6')]: {
      ...base,
      deployment: {
        repository: 'team/infra',
        pullRequest: 45,
        observation: { mergeSha: 'd'.repeat(40), state: 'other' },
      },
    },
    [key('7')]: {
      ...base,
      deployment: {
        repository: 'team/infra',
        pullRequest: 46,
        observation: { state: 'deployment_succeeded' },
      },
    },
  };
  await writeFile(
    file,
    JSON.stringify({
      ...fullLedger(),
      version: 7,
      meta: { ...fullLedger().meta, release_tickets: rows },
    }),
  );
  const store = new JobStore(file, { error() {} });
  await store.load();
  await store.persist(NOW);
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, LEDGER_VERSION);
  const expected = {
    [key('1')]: rows[key('1')],
    [key('2')]: rows[key('2')],
    [key('3')]: rows[key('3')],
    [key('4')]: rows[key('4')],
  };
  assert.deepEqual({ ...reloaded.meta.release_tickets }, expected);
  assert.deepEqual(saved.meta.release_tickets, expected);
});

test('a version 6 ledger keeps its holds as they are, legacy or with a complete risk pair, and drops a half risk pair', async () => {
  const base = { repository: 'owner/hello', number: 4, sha: 'abc', since: NOW, merge_after: null, check_at: NOW };
  const { store, saved } = await roundTrip({
    version: 6,
    jobs: [],
    holds: {
      'owner/hello#pr4': base,
      'owner/hello#pr5': { ...base, number: 5, risk_merge_base: null, risk_policy_revision: 'rev-1' },
      'owner/hello#pr6': { ...base, number: 6, risk_merge_base: 'b'.repeat(40), risk_policy_revision: 'rev-1' },
      'owner/hello#pr7': { ...base, number: 7, risk_policy_revision: 'rev-1' },
      'owner/hello#pr8': { ...base, number: 8, risk_merge_base: 'b'.repeat(40) },
    },
  });
  assert.equal(saved.version, LEDGER_VERSION);
  assert.deepEqual(Object.keys(saved.holds).sort(), ['owner/hello#pr4', 'owner/hello#pr5', 'owner/hello#pr6']);
  assert.deepEqual(saved.holds['owner/hello#pr4'], base);
  assert.equal(saved.holds['owner/hello#pr5'].risk_merge_base, null);
  assert.equal(saved.holds['owner/hello#pr6'].risk_policy_revision, 'rev-1');
  assert.equal(store.holds.size, 3);
});

test('a save keeps the previous ledger as jobs.json.bak and the new one as the ledger file', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  await store.load();
  await store.persist(NOW);
  const first = await readFile(file, 'utf8');
  store.jobs.set('j1', job('j1', 1));
  await store.persist(NOW);

  assert.equal(await readFile(file + '.bak', 'utf8'), first);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).jobs.length, 1);
});

test('a damaged ledger stops the start with a message that names the backup, and the backup restores by hand', async () => {
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file, { error() {} });
  await store.load();
  store.jobs.set('j1', job('j1', 1));
  await store.persist(NOW);
  store.jobs.set('j2', job('j2', 2));
  await store.persist(NOW);
  await writeFile(file, '{"version": 8, "jobs": [');

  const damaged = new JobStore(file, { error() {} });
  await assert.rejects(damaged.load(), (error) => {
    assert.match(error.message, /Invalid job store/);
    assert.match(error.message, /not valid JSON/);
    assert.ok(error.message.includes(file + '.bak'), error.message);
    assert.match(error.message, /does not restore it on its own/);
    return true;
  });

  await writeFile(file, await readFile(file + '.bak', 'utf8'));
  const restored = new JobStore(file, { error() {} });
  await restored.load();
  assert.deepEqual([...restored.jobs.keys()], ['j1']);
});
