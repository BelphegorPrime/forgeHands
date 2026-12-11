// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Tests for sanitizeRiskRecord: valid record, dropped keys, scalar field rules.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JobStore } from '../src/store/jobs.ts';
import { sanitizeRiskRecord } from '../src/store/risk-records.ts';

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
  const key = store.reviewKey(valid.repository, valid.pullRequest);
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
      [store.reviewKey(other.repository, other.pullRequest), other],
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
  assert.deepEqual(store.riskRecords, new Map([[store.reviewKey(valid.repository, valid.pullRequest), valid]]));
  assert.deepEqual(lines, Array(3).fill('ledger: refused an invalid risk record'));
});
