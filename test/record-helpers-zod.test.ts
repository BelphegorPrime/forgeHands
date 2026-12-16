import assert from 'node:assert/strict';
import test from 'node:test';
import { assessCatalogSuggestion, type TicketSnapshot } from '#src/catalog/evidence.js';
import { decodeConfigDocument, parseConfigDocument } from '#src/runtime/config-file.js';
import { isRecord } from '#src/utils/records.js';

test('the shared record check accepts plain objects, including empty and null-prototype ones', () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord({ version: 1, nested: { a: [1] } }), true);
  assert.equal(isRecord(Object.create(null)), true);
});

test('the shared record check rejects null, arrays and primitives', () => {
  assert.equal(isRecord(null), false);
  assert.equal(isRecord(undefined), false);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord([{ a: 1 }]), false);
  assert.equal(isRecord('text'), false);
  assert.equal(isRecord(42), false);
  assert.equal(isRecord(true), false);
  assert.equal(
    isRecord(() => ({})),
    false,
  );
});

test('a config file whose top level is a list or a scalar is rejected as having no version', () => {
  for (const text of ['- 1\n- 2\n', 'just text\n', '42\n']) {
    assert.throws(() => parseConfigDocument(text), /requires version: 1/, text);
  }
});

test('a config file whose top level is a mapping is accepted, and a list section value is rejected', () => {
  assert.equal(parseConfigDocument('version: 1\n').version, 1);
  assert.throws(
    () => decodeConfigDocument(parseConfigDocument('version: 1\nstorage: []\n')),
    /unsupported section or an invalid section value/,
  );
  assert.throws(
    () => decodeConfigDocument(parseConfigDocument('version: 1\nstorage: null\n')),
    /unsupported section or an invalid section value/,
  );
  assert.deepEqual(Object.keys(decodeConfigDocument(parseConfigDocument('version: 1\nstorage: {}\n')).settings), []);
});

test('a catalog suggestion that is not a record is never supported, whatever its shape', () => {
  const snapshot: TicketSnapshot = {
    repository: 'example/widgets',
    revision: 'snapshot-7',
    tickets: [{ number: 31, forgeState: 'closed', criteria: ['start'] }],
    facts: [{ id: 'check:1', ticket: 31, kind: 'criterion-met', criterion: 'start' }],
  };
  const rejected = [null, undefined, [], ['not', 'a', 'record'], 'text', 7];
  const reference = assessCatalogSuggestion(snapshot, snapshot.revision, null);
  assert.notEqual(reference.kind, 'supported');
  for (const suggestion of rejected) {
    assert.deepEqual(assessCatalogSuggestion(snapshot, snapshot.revision, suggestion), reference);
  }
});
