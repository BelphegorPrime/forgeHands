import { test, type TestContext } from 'node:test';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { JobStore } from '../src/store/jobs.ts';
import {
  WRITABLE_DECISION_KINDS,
  DECISION_STATUSES,
  decisionContinuationKey,
  parseDecisionRequest,
  parseDecisionRecord,
} from '../src/types/decision.ts';

function validRequest() {
  return {
    id: 'd1',
    kind: 'retry_handback',
    repository: 'marcel/forgeHands',
    issue: 7,
    branch: 'ai/issue-7',
    head: 'a'.repeat(40),
    evidence: [{ type: 'job', id: 'j1', sha: 'a'.repeat(40) }],
    scope: 'handback',
    options: [
      { id: 'retry', label: 'Retry', consequence: 'Runs again' },
      { id: 'hold', label: 'Hold', consequence: 'Waits for a human' },
    ],
    recommended: 'retry',
    risk: 'low',
    policyVersion: 'p1',
    reason: 'r',
    provenance: 'test',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
  };
}

test('decision kinds: only retry_handback is writable', () => {
  assert.deepEqual(WRITABLE_DECISION_KINDS, ['retry_handback']);
});

test('decision statuses and continuation key', () => {
  assert.deepEqual(DECISION_STATUSES, ['pending', 'resolved', 'rejected', 'deferred', 'expired', 'stale']);
  assert.strictEqual(decisionContinuationKey('d1'), 'decision:d1');
});

test('parseDecisionRequest accepts a valid request and returns an equal copy', () => {
  assert.deepEqual(parseDecisionRequest(validRequest()), validRequest());
});

test('parseDecisionRequest rejects a wrong kind', () => {
  const r: any = validRequest();
  r.kind = 'nope';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects an empty id', () => {
  const r: any = validRequest();
  r.id = '';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a bad repository', () => {
  const r: any = validRequest();
  r.repository = 'nope';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a non-integer issue', () => {
  const r: any = validRequest();
  r.issue = 1.5;
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a head that is too short', () => {
  const r: any = validRequest();
  r.head = 'a'.repeat(39);
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects an uppercase head', () => {
  const r: any = validRequest();
  r.head = 'A'.repeat(40);
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects no options', () => {
  const r: any = validRequest();
  r.options = [];
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects 11 options', () => {
  const r: any = validRequest();
  r.options = Array.from({ length: 11 }, (_, i) => ({ id: 'o' + i, label: 'L', consequence: 'C' }));
  r.recommended = 'o0';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects duplicate option ids', () => {
  const r: any = validRequest();
  r.options = [
    { id: 'retry', label: 'A', consequence: 'x' },
    { id: 'retry', label: 'B', consequence: 'y' },
  ];
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a recommended id not in options', () => {
  const r: any = validRequest();
  r.recommended = 'missing';
  assert.strictEqual(parseDecisionRequest(r), null);
});
test('parseDecisionRequest rejects risk critical', () => {
  const r: any = validRequest();
  r.risk = 'critical';
  assert.strictEqual(parseDecisionRequest(r), null);
});
test('parseDecisionRequest rejects confidence 1.5', () => {
  const r: any = validRequest();
  r.confidence = 1.5;
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a timestamp without Z', () => {
  assert.equal(parseDecisionRequest({ ...validRequest(), createdAt: '2026-01-01T00:00:00+00:00' }), null);
});

test('parseDecisionRequest rejects a timestamp that is not canonical', () => {
  assert.equal(parseDecisionRequest({ ...validRequest(), createdAt: '2026-01-01' }), null);
});

test('parseDecisionRequest rejects expiresAt equal to createdAt', () => {
  const input = validRequest();
  assert.equal(parseDecisionRequest({ ...input, expiresAt: input.createdAt }), null);
});

test('parseDecisionRequest rejects non-object input', () => {
  for (const input of [null, [], 'x']) {
    assert.equal(parseDecisionRequest(input), null);
  }
});

test('parseDecisionRequest drops unknown keys', () => {
  const input = validRequest();
  const options = input.options.map((option, index) => (index === 0 ? { ...option, extra: 1 } : option));
  assert.deepEqual(parseDecisionRequest({ ...input, extra: 1, options }), validRequest());
});

test('parseDecisionRequest does not mutate the input', () => {
  const input = validRequest();
  const before = structuredClone(input);
  assert.ok(parseDecisionRequest(input));
  assert.deepEqual(input, before);
});

test('parseDecisionRequest output shares no nested references with the input', () => {
  const input = validRequest();
  const out = parseDecisionRequest(input);
  assert.ok(out);
  assert.notStrictEqual(out.options, input.options);
  assert.notStrictEqual(out.options[0], input.options[0]);
  assert.notStrictEqual(out.evidence, input.evidence);
  assert.notStrictEqual(out.evidence[0], input.evidence[0]);
});

function validRecord() {
  const request = validRequest();
  return { ...request, version: 1, status: 'pending', continuation: { key: 'decision:' + request.id, state: 'none' } };
}

function resolvedRecord() {
  return {
    ...validRecord(),
    status: 'resolved',
    resolution: {
      option: 'retry',
      reason: 'Reviewed the fixture.',
      actor: { type: 'forge_human', login: 'operator' },
      resolvedAt: '2026-01-01T04:00:00.000Z',
      audit: '',
    },
  };
}

test('parseDecisionRecord round-trips a valid pending record', () => {
  assert.deepEqual(parseDecisionRecord(validRecord()), validRecord());
});

test('parseDecisionRecord round-trips a forge_human resolution without requiring a continuation to start', () => {
  assert.deepEqual(parseDecisionRecord(resolvedRecord()), resolvedRecord());
});

test('parseDecisionRecord still accepts a legacy resolved row without resolution metadata', () => {
  const record = { ...validRecord(), status: 'resolved' };
  assert.deepEqual(parseDecisionRecord(record), record);
});

test('parseDecisionRecord retains a continuation job ID and exact UTC timestamp', () => {
  const record = validRecord();
  const continuation = {
    ...record.continuation,
    state: 'claimed',
    jobId: 'job-42',
    updatedAt: '2026-01-01T04:00:00.000Z',
  };
  assert.deepEqual(parseDecisionRecord({ ...record, continuation }), { ...record, continuation });
});

for (const [description, invalid] of [
  ['version zero', () => ({ ...validRecord(), version: 0 })],
  ['a fractional version', () => ({ ...validRecord(), version: 1.5 })],
  ['a string version', () => ({ ...validRecord(), version: '1' })],
  ['an unsafe version', () => ({ ...validRecord(), version: Number.MAX_SAFE_INTEGER + 1 })],
  ['an unknown status', () => ({ ...validRecord(), status: 'done' })],
  ['a foreign continuation key', () => ({ ...validRecord(), continuation: { key: 'decision:other', state: 'none' } })],
  ['a missing continuation', () => ({ ...validRecord(), continuation: undefined })],
  [
    'an unknown continuation state',
    () => ({ ...validRecord(), continuation: { ...validRecord().continuation, state: 'running' } }),
  ],
  [
    'an empty continuation job ID',
    () => ({ ...validRecord(), continuation: { ...validRecord().continuation, jobId: '' } }),
  ],
  [
    'a noncanonical continuation timestamp',
    () => ({ ...validRecord(), continuation: { ...validRecord().continuation, updatedAt: '2026-01-01' } }),
  ],
  [
    'an unknown resolution option',
    () => ({ ...resolvedRecord(), resolution: { ...resolvedRecord().resolution, option: 'not-an-option' } }),
  ],
  [
    'a malformed resolution timestamp',
    () => ({ ...resolvedRecord(), resolution: { ...resolvedRecord().resolution, resolvedAt: 'yesterday' } }),
  ],
  [
    'a forge_human without a login',
    () => ({ ...resolvedRecord(), resolution: { ...resolvedRecord().resolution, actor: { type: 'forge_human' } } }),
  ],
  [
    'a forge_human with an empty login',
    () => ({
      ...resolvedRecord(),
      resolution: { ...resolvedRecord().resolution, actor: { type: 'forge_human', login: '' } },
    }),
  ],
  ['a pending record with a resolution', () => ({ ...resolvedRecord(), status: 'pending' })],
  ['a non-writable kind', () => ({ ...validRecord(), kind: 'merge' })],
  ['non-object input', () => null],
] as const) {
  test('parseDecisionRecord rejects ' + description, () => {
    assert.equal(parseDecisionRecord(invalid()), null);
  });
}

test('parseDecisionRecord drops unknown keys from the record, resolution, actor and continuation', () => {
  const record = resolvedRecord();
  assert.deepEqual(
    parseDecisionRecord({
      ...record,
      extra: true,
      resolution: { ...record.resolution, extra: true, actor: { ...record.resolution.actor, extra: true } },
      continuation: { ...record.continuation, extra: true },
    }),
    record,
  );
  assert.deepEqual(
    parseDecisionRecord({
      ...record,
      resolution: { ...record.resolution, actor: { type: 'control_token', login: 'ignored' } },
    }),
    { ...record, resolution: { ...record.resolution, actor: { type: 'control_token' } } },
  );
});

test('parseDecisionRecord does not mutate the input or share nested references', () => {
  const input = resolvedRecord();
  const before = structuredClone(input);
  const parsed = parseDecisionRecord(input);
  assert.ok(parsed?.resolution);
  assert.deepEqual(input, before);
  assert.notStrictEqual(parsed.resolution, input.resolution);
  assert.notStrictEqual(parsed.resolution.actor, input.resolution.actor);
  assert.notStrictEqual(parsed.continuation, input.continuation);
  assert.notStrictEqual(parsed.options, input.options);
  assert.notStrictEqual(parsed.evidence, input.evidence);
});

async function decisionLedger(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-decisions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const log: string[] = [];
  const open = () =>
    new JobStore(file, {
      error: (message) => {
        log.push(String(message));
      },
    });
  const reload = async () => {
    const store = open();
    await store.load();
    return store;
  };
  return { file, log, store: open(), reload };
}

const tryDecision = () => parseDecisionRequest(validRequest())!;

const resolution = {
  option: 'retry',
  reason: 'checked the evidence',
  actor: { type: 'forge_human' as const, login: 'operator' },
  resolvedAt: '2026-01-01T01:00:00.000Z',
};

test('a pending decision survives a reload unchanged', async (t) => {
  const { store, reload } = await decisionLedger(t);
  const created = await store.createDecision(tryDecision());
  assert.equal(created.ok, true);
  assert.equal(created.record.status, 'pending');
  assert.equal(created.record.version, 1);
  assert.deepEqual((await reload()).listDecisions(), [created.record]);
});

test('a resolved decision keeps its resolution, actor and version after reload', async (t) => {
  const { store, reload } = await decisionLedger(t);
  await store.createDecision(tryDecision());
  const updated = await store.updateDecision('d1', 1, { status: 'resolved', resolution });
  assert.equal(updated.ok, true);
  const record = (await reload()).getDecision('d1');
  assert.equal(record?.version, 2);
  assert.equal(record?.status, 'resolved');
  assert.deepEqual(record?.resolution, resolution);
});

test('a claimed continuation reloads as claimed and is not pruned by persist', async (t) => {
  const { store, reload } = await decisionLedger(t);
  await store.createDecision(tryDecision());
  const saved = await store.updateDecision('d1', 1, {
    continuation: { state: 'claimed', jobId: 'original-assignment' },
  });
  assert.equal(saved.ok, true);
  const firstReload = await reload();
  assert.deepEqual(firstReload.getDecision('d1')?.continuation, {
    key: 'decision:d1',
    state: 'claimed',
    jobId: 'original-assignment',
  });
  await firstReload.persist(Date.parse('2050-01-01T00:00:00.000Z'));
  assert.deepEqual((await reload()).getDecision('d1'), saved.record);
});

test('an expired decision id cannot be created again, even after reload', async (t) => {
  const { store, reload } = await decisionLedger(t);
  const request = tryDecision();
  await store.createDecision(request);
  const expired = await store.updateDecision('d1', 1, { status: 'expired' });
  assert.equal(expired.ok, true);
  const exists = { ok: false, reason: 'exists', current: expired.record };
  assert.deepEqual(await store.createDecision(request), exists);
  assert.deepEqual(await (await reload()).createDecision(request), exists);
});

test('malformed decision rows are dropped on load with one diagnostic per entry', async (t) => {
  const { file, log, reload } = await decisionLedger(t);
  const row = (id: string) => ({
    ...tryDecision(),
    id,
    version: 1,
    status: 'pending',
    continuation: { key: 'decision:' + id, state: 'none' },
  });
  const good = row('good');
  await writeFile(
    file,
    JSON.stringify({
      version: 4,
      jobs: [],
      decisions: {
        good,
        version: { ...row('version'), version: '1' },
        status: { ...row('status'), status: 'unknown' },
        continuation: { ...row('continuation'), continuation: { key: 'wrong', state: 'none' } },
        recommendation: { ...row('recommendation'), recommended: 'absent' },
        mismatch: row('different'),
      },
    }),
  );
  assert.deepEqual((await reload()).listDecisions(), [good]);
  assert.deepEqual(
    log,
    ['version', 'status', 'continuation', 'recommendation', 'mismatch'].map(
      (key) => 'ledger: dropped an invalid entry of decisions (' + key + ')',
    ),
  );
});

test('a stale expectedVersion returns stale_version without changing memory or disk', async (t) => {
  const { file, store } = await decisionLedger(t);
  const created = await store.createDecision(tryDecision());
  assert.equal(created.ok, true);
  const before = await readFile(file, 'utf8');
  assert.deepEqual(await store.updateDecision('d1', 2, { status: 'deferred' }), {
    ok: false,
    reason: 'stale_version',
    current: created.record,
  });
  assert.deepEqual(store.getDecision('d1'), created.record);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('two concurrent updates with the same expectedVersion: exactly one wins and is durable', async (t) => {
  const { file, store, reload } = await decisionLedger(t);
  await store.createDecision(tryDecision());
  const results = await Promise.all([
    store.updateDecision('d1', 1, { status: 'resolved', resolution }),
    store.updateDecision('d1', 1, { status: 'deferred' }),
  ]);
  const winner = results.find((result) => result.ok);
  assert.ok(winner?.ok);
  assert.equal(winner.record.version, 2);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.deepEqual(
    results.find((result) => !result.ok),
    { ok: false, reason: 'stale_version', current: winner.record },
  );
  assert.deepEqual((await reload()).getDecision('d1'), winner.record);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).decisions, { d1: winner.record });
});

test('failed decision writes leave committed views and the previous file intact and allow retries', async (t) => {
  const { file, store, reload } = await decisionLedger(t);
  await store.persist();
  const saved = file + '.previous';
  const obstruct = async () => {
    await rename(file, saved);
    await mkdir(file);
  };
  const recover = async () => {
    await rm(file, { recursive: true });
    await rename(saved, file);
  };

  await obstruct();
  await assert.rejects(store.createDecision(tryDecision()));
  assert.equal(store.getDecision('d1'), null);
  assert.deepEqual(store.listDecisions(), []);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(saved, 'utf8')), 'decisions'), false);
  await recover();
  assert.deepEqual((await reload()).listDecisions(), []);
  const created = await store.createDecision(tryDecision());
  assert.equal(created.ok, true);

  const update = { status: 'resolved' as const, resolution };
  await obstruct();
  await assert.rejects(store.updateDecision('d1', 1, update));
  assert.deepEqual(store.getDecision('d1'), created.record);
  assert.deepEqual(JSON.parse(await readFile(saved, 'utf8')).decisions.d1, created.record);
  await recover();
  const retried = await store.updateDecision('d1', 1, update);
  assert.equal(retried.ok, true);
  assert.deepEqual((await reload()).getDecision('d1'), retried.record);
});

test('decision reads return copies of their options and continuation', async (t) => {
  const { store } = await decisionLedger(t);
  const created = await store.createDecision(tryDecision());
  assert.equal(created.ok, true);
  const lookup = store.getDecision('d1')!;
  lookup.scope = 'unrelated';
  lookup.options[0].label = 'corrupted';
  const [listed] = store.listDecisions();
  listed.options.length = 0;
  listed.continuation.key = 'other';
  assert.deepEqual(store.getDecision('d1'), created.record);
  assert.deepEqual(store.listDecisions(), [created.record]);
});

test('a resolved record cannot be moved back to pending', async (t) => {
  const { store, reload } = await decisionLedger(t);
  await store.createDecision(tryDecision());
  const resolved = await store.updateDecision('d1', 1, { status: 'resolved', resolution });
  assert.equal(resolved.ok, true);
  assert.deepEqual(await store.updateDecision('d1', 2, { status: 'pending' }), { ok: false, reason: 'invalid' });
  assert.deepEqual((await reload()).getDecision('d1'), resolved.record);
});
