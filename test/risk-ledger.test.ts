// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Tests for sanitizeRiskRecord: valid record, dropped keys, scalar field rules.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore, LEDGER_VERSION } from '../src/store/jobs.ts';
import { sanitizeRiskRecord } from '../src/store/risk-records.ts';
import { prKey } from '../src/utils/keys.ts';

const valid = {
  repository: 'marcel/forgehands',
  pullRequest: 7,
  head: 'a'.repeat(40),
  mergeBase: 'b'.repeat(40),
  assessedAt: 1700000000000,
  policyRevision: 'rev-1',
  mode: 'advisory',
  severity: 'elevated',
  matchedRuleIds: ['migrations'],
  gates: {
    requiredChecks: ['ci/test'],
    migrationProofChecks: ['ci/migrate'],
    securityReview: true,
    human: false,
  },
  missingEvidence: ['no migration proof'],
};

test('valid record returns a deep-equal copy that is not the same object', () => {
  const result = sanitizeRiskRecord(valid);
  assert.deepEqual(result, valid);
  assert.notEqual(result, valid);
});

test('unknown top-level key is dropped', () => {
  const input = structuredClone(valid);
  input.unknownKey = 'dropped';
  const result = sanitizeRiskRecord(input);
  assert.deepEqual(result, valid);
});

test('unknown gates key is dropped', () => {
  const input = structuredClone(valid);
  input.gates.unknownKey = 'dropped';
  const result = sanitizeRiskRecord(input);
  assert.deepEqual(result, valid);
});

test('repository uppercase returns null', () => {
  const input = structuredClone(valid);
  input.repository = 'Marcel/forgehands';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('repository no slash returns null', () => {
  const input = structuredClone(valid);
  input.repository = 'marcel';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('repository longer than 200 chars returns null', () => {
  const input = structuredClone(valid);
  input.repository = 'a'.repeat(201) + '/b';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('repository empty returns null', () => {
  const input = structuredClone(valid);
  input.repository = '';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('pullRequest 0 returns null', () => {
  const input = structuredClone(valid);
  input.pullRequest = 0;
  assert.equal(sanitizeRiskRecord(input), null);
});

test('pullRequest 1.5 returns null', () => {
  const input = structuredClone(valid);
  input.pullRequest = 1.5;
  assert.equal(sanitizeRiskRecord(input), null);
});

test('pullRequest string returns null', () => {
  const input = structuredClone(valid);
  input.pullRequest = '7';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('assessedAt -1 returns null', () => {
  const input = structuredClone(valid);
  input.assessedAt = -1;
  assert.equal(sanitizeRiskRecord(input), null);
});

test('assessedAt 1.5 returns null', () => {
  const input = structuredClone(valid);
  input.assessedAt = 1.5;
  assert.equal(sanitizeRiskRecord(input), null);
});

test('head too short returns null', () => {
  const input = structuredClone(valid);
  input.head = 'a'.repeat(39);
  assert.equal(sanitizeRiskRecord(input), null);
});

test('head uppercase hex returns null', () => {
  const input = structuredClone(valid);
  input.head = 'A'.repeat(40);
  assert.equal(sanitizeRiskRecord(input), null);
});

test('head non-hex returns null', () => {
  const input = structuredClone(valid);
  input.head = 'g'.repeat(40);
  assert.equal(sanitizeRiskRecord(input), null);
});

test('mergeBase undefined returns null', () => {
  const input = structuredClone(valid);
  input.mergeBase = undefined;
  assert.equal(sanitizeRiskRecord(input), null);
});

test('mergeBase zz returns null', () => {
  const input = structuredClone(valid);
  input.mergeBase = 'zz';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('mergeBase null stays valid', () => {
  const input = structuredClone(valid);
  input.mergeBase = null;
  const result = sanitizeRiskRecord(input);
  assert.deepEqual(result, { ...valid, mergeBase: null });
});

test('policyRevision empty returns null', () => {
  const input = structuredClone(valid);
  input.policyRevision = '';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('policyRevision 65 chars returns null', () => {
  const input = structuredClone(valid);
  input.policyRevision = 'a'.repeat(65);
  assert.equal(sanitizeRiskRecord(input), null);
});

test('policyRevision with space returns null', () => {
  const input = structuredClone(valid);
  input.policyRevision = 'rev 1';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('mode strict returns null', () => {
  const input = structuredClone(valid);
  input.mode = 'strict';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('severity critical returns null', () => {
  const input = structuredClone(valid);
  input.severity = 'critical';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('gates missing returns null', () => {
  const input = structuredClone(valid);
  delete input.gates;
  assert.equal(sanitizeRiskRecord(input), null);
});

test('gates securityReview string returns null', () => {
  const input = structuredClone(valid);
  input.gates.securityReview = 'yes';
  assert.equal(sanitizeRiskRecord(input), null);
});

test('gates human as number returns null', () => {
  const input = structuredClone(valid);
  input.gates.human = 1;
  assert.equal(sanitizeRiskRecord(input), null);
});

test('non-object null returns null', () => {
  assert.equal(sanitizeRiskRecord(null), null);
});

test('non-object undefined returns null', () => {
  assert.equal(sanitizeRiskRecord(undefined), null);
});

test('non-object string returns null', () => {
  assert.equal(sanitizeRiskRecord('x'), null);
});

test('non-object number returns null', () => {
  assert.equal(sanitizeRiskRecord(42), null);
});

test('non-object array returns null', () => {
  assert.equal(sanitizeRiskRecord([]), null);
});

const listLocations = {
  matchedRuleIds: (r, v) => {
    r.matchedRuleIds = v;
  },
  missingEvidence: (r, v) => {
    r.missingEvidence = v;
  },
  'gates.requiredChecks': (r, v) => {
    r.gates.requiredChecks = v;
  },
  'gates.migrationProofChecks': (r, v) => {
    r.gates.migrationProofChecks = v;
  },
};

for (const [name, set] of Object.entries(listLocations)) {
  test(`${name}: 51 entries returns null`, () => {
    const input = structuredClone(valid);
    set(
      input,
      Array.from({ length: 51 }, (_, i) => 'r' + i),
    );
    assert.equal(sanitizeRiskRecord(input), null);
  });
  test(`${name}: 50 entries accepted`, () => {
    const list = Array.from({ length: 50 }, (_, i) => 'r' + i);
    const input = structuredClone(valid);
    set(input, list);
    const result = sanitizeRiskRecord(input);
    assert.notEqual(result, null);
    assert.deepEqual(
      name.split('.').reduce((o, k) => o[k], result),
      list,
    );
  });
}

for (const [name, set] of Object.entries(listLocations)) {
  test(`${name}: 101-char name returns null`, () => {
    const input = structuredClone(valid);
    set(input, ['a'.repeat(101)]);
    assert.equal(sanitizeRiskRecord(input), null);
  });
  test(`${name}: 100-char name accepted`, () => {
    const input = structuredClone(valid);
    set(input, ['a'.repeat(100)]);
    assert.notEqual(sanitizeRiskRecord(input), null);
  });
}

for (const [name, set] of Object.entries(listLocations)) {
  test(`${name}: empty string element returns null`, () => {
    const input = structuredClone(valid);
    set(input, ['']);
    assert.equal(sanitizeRiskRecord(input), null);
  });
  test(`${name}: number element returns null`, () => {
    const input = structuredClone(valid);
    set(input, [5]);
    assert.equal(sanitizeRiskRecord(input), null);
  });
  test(`${name}: character outside allowed set returns null`, () => {
    const input = structuredClone(valid);
    set(input, ['bad;name']);
    assert.equal(sanitizeRiskRecord(input), null);
  });
  test(`${name}: non-array list returns null`, () => {
    const input = structuredClone(valid);
    set(input, 'not-a-list');
    assert.equal(sanitizeRiskRecord(input), null);
  });
}

test('matchedRuleIds duplicates collapse and order is kept', () => {
  const input = structuredClone(valid);
  input.matchedRuleIds = ['b', 'a', 'b', 'c', 'a'];
  assert.deepEqual(sanitizeRiskRecord(input).matchedRuleIds, ['b', 'a', 'c']);
});

test('gates.requiredChecks duplicates collapse and order is kept', () => {
  const input = structuredClone(valid);
  input.gates.requiredChecks = ['b', 'a', 'b', 'c', 'a'];
  assert.deepEqual(sanitizeRiskRecord(input).gates.requiredChecks, ['b', 'a', 'c']);
});

test('extra body, comment and token keys are dropped', () => {
  const input = structuredClone(valid);
  input.body = 'forge text';
  input.comment = 'forge comment';
  input.token = 'secret-token-value';
  input.gates.token = 'secret-token-value';
  const result = sanitizeRiskRecord(input);
  assert.deepEqual(Object.keys(result).sort(), Object.keys(valid).sort());
  assert.deepEqual(Object.keys(result.gates).sort(), Object.keys(valid.gates).sort());
  assert.equal(JSON.stringify(result).includes('secret-token-value'), false);
  assert.equal(JSON.stringify(result).includes('forge text'), false);
});

test('JobStore keeps only the last sanitized snapshot for each canonical PR', () => {
  const store = new JobStore('unused.json');
  const input = {
    ...structuredClone(valid),
    repository: 'Marcel/ForgeHands',
    comment: 'untrusted forge text',
    gates: { ...structuredClone(valid.gates), unknown: 'discard' },
  };
  const untouched = structuredClone(input);
  const key = prKey(valid.repository, valid.pullRequest);
  store.setRiskRecord(input);
  assert.deepEqual(input, untouched);
  assert.deepEqual(store.riskRecords.get(key), valid);
  input.gates.requiredChecks.push('ci/late');
  assert.deepEqual(store.riskRecords.get(key), valid);

  const changedHead = { ...valid, head: 'c'.repeat(40) };
  store.setRiskRecord(changedHead);
  assert.deepEqual(store.riskRecords.get(key), changedHead);
  const changedPolicy = { ...changedHead, policyRevision: 'rev-2' };
  const other = { ...valid, pullRequest: valid.pullRequest + 1 };
  store.setRiskRecord(other);
  store.setRiskRecord(changedPolicy);
  assert.deepEqual(
    store.riskRecords,
    new Map([
      [key, changedPolicy],
      [prKey(other.repository, other.pullRequest), other],
    ]),
  );
});

test('JobStore refuses invalid snapshots without replacing its last good record', () => {
  const lines = [];
  const store = new JobStore('unused.json', { error: (message) => lines.push(message) });
  store.setRiskRecord(valid);
  store.setRiskRecord({ ...valid, head: 'not-a-sha' });
  store.setRiskRecord({ ...valid, repository: 42 });
  store.setRiskRecord(null);
  assert.deepEqual(store.riskRecords, new Map([[prKey(valid.repository, valid.pullRequest), valid]]));
  assert.deepEqual(lines, Array(3).fill('ledger: refused an invalid risk record'));
});

async function riskFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'fh-risk-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'jobs.json');
}

const riskKey = (record) => record.repository + '#pr' + record.pullRequest;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

test('a risk snapshot survives a real-ledger round trip with only sanitized fields', async (t) => {
  const file = await riskFile(t);
  const writer = new JobStore(file);
  const input = {
    ...valid,
    body: 'private pull request body',
    token: 'private credential',
    privateValue: 'unexpected provider data',
    gates: { ...valid.gates, privateValue: 'unexpected nested data' },
  };
  writer.setRiskRecord(input);
  await writer.persist(valid.assessedAt);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, LEDGER_VERSION);
  assert.deepEqual(saved.risk_records, { [riskKey(valid)]: valid });
  assert.equal(JSON.stringify(saved.risk_records).includes('body'), false);
  assert.equal(JSON.stringify(saved.risk_records).includes('token'), false);
  const reader = new JobStore(file);
  await reader.load();
  assert.deepEqual(reader.riskRecords, new Map([[riskKey(valid), valid]]));
});

test('load discards mismatched keys and malformed rows without exposing ledger content', async (t) => {
  const file = await riskFile(t);
  const errors = [];
  await writeFile(
    file,
    JSON.stringify({
      version: LEDGER_VERSION,
      jobs: [],
      risk_records: {
        [riskKey(valid)]: { ...valid, extra: 'unexpected provider data' },
        'marcel/forgehands#pr07': valid,
        'Marcel/ForgeHands#pr7': valid,
        'private-source#pr7': valid,
        'marcel/forgehands#pr8': { ...valid, pullRequest: 8, severity: 'critical' },
        'marcel/forgehands#pr9': { ...valid, pullRequest: 9, head: 'not an object id' },
      },
    }),
  );
  const store = new JobStore(file, { error: (message) => errors.push(message) });
  await store.load();
  assert.deepEqual(store.riskRecords, new Map([[riskKey(valid), valid]]));
  assert.deepEqual(errors, Array(5).fill('ledger: dropped an invalid entry of risk_records (invalid record)'));
});

test('persist prunes records strictly older than seven days and omits the collection once empty', async (t) => {
  const file = await riskFile(t);
  const boundary = { ...valid, assessedAt: valid.assessedAt - WEEK_MS };
  const old = { ...boundary, pullRequest: 8, assessedAt: boundary.assessedAt - 1 };
  await writeFile(
    file,
    JSON.stringify({
      version: LEDGER_VERSION,
      jobs: [],
      risk_records: { [riskKey(old)]: old, [riskKey(boundary)]: boundary },
    }),
  );
  const store = new JobStore(file);
  await store.load();
  assert.equal(store.riskRecords.size, 2, 'load only caps; it does not prune using the real clock');
  await store.persist(valid.assessedAt);
  assert.deepEqual(store.riskRecords, new Map([[riskKey(boundary), boundary]]));
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).risk_records, { [riskKey(boundary)]: boundary });
  await store.persist(valid.assessedAt + 1);
  assert.equal(store.riskRecords.size, 0);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'risk_records'), false);
});

test('load and persist cap risk records by newest assessment then ascending canonical key', async (t) => {
  const file = await riskFile(t);
  const ties = Array.from({ length: 501 }, (_, i) => ({
    ...valid,
    repository: 'owner/repo-' + String(i).padStart(3, '0'),
  }));
  const newer = { ...valid, repository: 'owner/zzz', assessedAt: valid.assessedAt + 1 };
  const oldest = { ...valid, repository: 'owner/aaa', assessedAt: valid.assessedAt - 1 };
  const input = [oldest, ...ties.toReversed(), newer];
  const expectedKeys = [riskKey(newer), ...ties.slice(0, 499).map(riskKey)];
  await writeFile(
    file,
    JSON.stringify({
      version: LEDGER_VERSION,
      jobs: [],
      risk_records: Object.fromEntries(input.map((record) => [riskKey(record), record])),
    }),
  );
  const store = new JobStore(file);
  await store.load();
  assert.deepEqual([...store.riskRecords.keys()], expectedKeys);

  for (const record of input) store.setRiskRecord(record);
  assert.equal(store.riskRecords.size, 503);
  await store.persist(newer.assessedAt);
  assert.deepEqual([...store.riskRecords.keys()], expectedKeys);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).risk_records), expectedKeys);
});

test('pre-existing ledgers without risk records still omit the optional field', async (t) => {
  const file = await riskFile(t);
  await writeFile(file, JSON.stringify({ version: LEDGER_VERSION, jobs: [] }));
  const store = new JobStore(file);
  await store.load();
  assert.equal(store.riskRecords.size, 0);
  await store.persist(valid.assessedAt);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(file, 'utf8')), 'risk_records'), false);
});

test('malformed risk collections are ignored without discarding the ledger', async (t) => {
  const file = await riskFile(t);
  for (const risk_records of [[valid], 'not a collection', null, { unknown: { body: 'not evidence' } }]) {
    const labels = { 'owner/repo#1': { labels: ['ai:ready'], seen: valid.assessedAt } };
    await writeFile(file, JSON.stringify({ version: 4, jobs: [], labels, risk_records }));
    const store = new JobStore(file);
    await store.load();
    assert.equal(store.riskRecords.size, 0);
    await store.persist(valid.assessedAt);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.version, LEDGER_VERSION);
    assert.deepEqual(saved.labels, labels);
    assert.equal(Object.hasOwn(saved, 'risk_records'), false);
  }
});

test('a risk-added hold keeps its merge base and policy revision through a real-ledger round trip', async (t) => {
  const file = await riskFile(t);
  const hold = {
    repository: 'owner/hello',
    number: 7,
    sha: 'a'.repeat(40),
    since: 1,
    merge_after: 2,
    check_at: 2,
    risk_merge_base: 'b'.repeat(40),
    risk_policy_revision: 'rev-1',
  };
  const writer = new JobStore(file);
  writer.holds.set('owner/hello#pr7', hold);
  await writer.persist(1);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, LEDGER_VERSION);
  const reader = new JobStore(file);
  await reader.load();
  assert.deepEqual(reader.holds.get('owner/hello#pr7'), hold);
});
