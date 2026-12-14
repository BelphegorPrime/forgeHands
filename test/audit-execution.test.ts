// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The correlation and policy-digest helpers that let audit events be linked and compared without storing any text.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  auditPolicyDigest,
  prAuditCorrelation,
  safeAudit,
  ticketAuditCorrelation,
} from '../src/agent/audit-context.ts';
import { JobStore } from '../src/store/jobs.ts';

function auditInput(overrides = {}) {
  return {
    sourceKey: { producer: 'forgejo', repository: 'owner/hello', issue: 7 },
    correlationId: 'owner/hello#7',
    repository: 'owner/hello',
    issue: 7,
    actor: 'agent',
    source: 'forgejo',
    type: 'dispatch',
    outcome: 'observed',
    reasonCode: 'observed',
    occurredAt: Date.UTC(2026, 0, 2),
    ...overrides,
  };
}

test('ticket correlation is lower-case and ends with #<issue>', () => {
  assert.equal(ticketAuditCorrelation('Owner/Hello', 7), 'owner/hello#7');
  assert.equal(ticketAuditCorrelation('owner/hello', 7), 'owner/hello#7');
  assert.doesNotMatch(ticketAuditCorrelation('Owner/Hello', 7), /[A-Z]/);
  assert.match(ticketAuditCorrelation('Owner/Hello', 7), /#7$/);
});

test('pull request correlation is lower-case and ends with #pr<number>', () => {
  assert.equal(prAuditCorrelation('Owner/Hello', 12), 'owner/hello#pr12');
  assert.doesNotMatch(prAuditCorrelation('Owner/Hello', 12), /[A-Z]/);
  assert.match(prAuditCorrelation('Owner/Hello', 12), /#pr12$/);
});

test('policy digest is the same for a different key insertion order', () => {
  const left = auditPolicyDigest('merge', { b: 2, a: 'yes', c: ['x', 'y'] });
  const right = auditPolicyDigest('merge', { c: ['x', 'y'], a: 'yes', b: 2 });
  assert.equal(left, right);
  assert.match(left, /^[0-9a-f]{64}$/);
});

test('policy digest keeps array order and changes with a value or a kind', () => {
  assert.notEqual(auditPolicyDigest('merge', { list: ['a', 'b'] }), auditPolicyDigest('merge', { list: ['b', 'a'] }));
  assert.notEqual(auditPolicyDigest('merge', { value: 1 }), auditPolicyDigest('merge', { value: 2 }));
  assert.notEqual(auditPolicyDigest('merge', { value: 1 }), auditPolicyDigest('retry', { value: 1 }));
});

test('policy digest hashes only the passed allowlisted object and no value of a key left out', () => {
  const wider = { maxBudget: 3, comment: 'raw-comment-text-must-not-appear' };
  const allowlisted = { maxBudget: wider.maxBudget };
  const digest = auditPolicyDigest('budget', allowlisted);
  assert.equal(digest, auditPolicyDigest('budget', { maxBudget: 3 }));
  assert.ok(!digest.includes('raw-comment-text-must-not-appear'));
});

test('safeAudit returns true when recordAudit returns an event', () => {
  assert.equal(safeAudit({ recordAudit: () => ({ eventId: 'a'.repeat(64) }) }, auditInput()), true);
});

test('safeAudit returns false without throwing when recordAudit returns null', () => {
  assert.equal(safeAudit({ recordAudit: () => null }, auditInput()), false);
});

test('safeAudit returns false without throwing when recordAudit throws, and never logs the input', () => {
  const logged = [];
  const logger = { error: (...args) => logged.push(args) };
  const input = auditInput({ correlationId: 'secret-correlation-marker' });
  assert.equal(
    safeAudit(
      {
        recordAudit: () => {
          throw new Error('boom');
        },
      },
      input,
      logger,
    ),
    false,
  );
  assert.equal(logged.length, 1);
  assert.ok(!JSON.stringify(logged).includes('secret-correlation-marker'));
});

test('safeAudit returns false for an input the real JobStore refuses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-context-'));
  try {
    const store = new JobStore(join(dir, 'jobs.json'), { error() {} });
    assert.equal(safeAudit(store, { correlationId: 'not-an-event' }), false);
    assert.equal(safeAudit(store, auditInput()), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
