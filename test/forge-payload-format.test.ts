import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeGitlabEvent } from '../src/forge/gitlab/webhook.ts';
import {
  decodeForgeCommitPrefix,
  decodeForgejoLabelSnapshot,
  decodeForgeRepositoryName,
  decodeGitlabApiLabelSnapshot,
  decodeGitlabHookLabelSnapshot,
  decodePositiveForgeNumber,
} from '../src/forge/payload-format.ts';

test('forge formats retain label spelling, order, and each provider field preference', () => {
  const values = ['one', { name: 'two', title: 'three' }, { name: '', title: 'four' }, null];
  assert.deepEqual(decodeForgejoLabelSnapshot(values), {
    ok: true,
    value: { names: ['one', 'two', ''], complete: false },
  });
  assert.deepEqual(decodeGitlabHookLabelSnapshot(values), {
    ok: true,
    value: { names: ['one', 'three', 'four'], complete: false },
  });
  assert.deepEqual(decodeGitlabApiLabelSnapshot(values), {
    ok: true,
    value: { names: ['one', 'two', 'four'], complete: false },
  });
  assert.deepEqual(decodeGitlabHookLabelSnapshot({}), { ok: false, issues: [{ code: 'invalid_type', path: [] }] });
});

test('GitLab keeps readable labels without inferring native evidence from a partial snapshot', () => {
  const base = {
    project: { path_with_namespace: 'Owner/project' },
    object_attributes: { iid: 10, action: 'update', type: 'Issue' },
  };
  const full = {
    ...base,
    changes: { labels: { previous: ['kept'], current: ['kept', { title: 'ai:ready' }] } },
  };
  const partial = { ...full, changes: { labels: { ...full.changes.labels, previous: ['kept', null] } } };
  const repos = new Set(['owner/project']);
  const positive = normalizeGitlabEvent('Issue Hook', full, repos, ['ai:ready'], { labelEvents: true });
  const uncertain = normalizeGitlabEvent('Issue Hook', partial, repos, ['ai:ready'], { labelEvents: true });
  assert.ok(positive && 'native_label_added' in positive);
  assert.ok(uncertain && uncertain.type === 'issues.labeled');
  assert.equal('native_label_added' in uncertain, false);
});

test('forge scalars retain accepted values without coercion or contextual policy', () => {
  assert.deepEqual(decodeForgeRepositoryName('Owner/Repo'), { ok: true, value: 'Owner/Repo' });
  assert.equal(decodeForgeRepositoryName(123).ok, false);
  assert.deepEqual(decodePositiveForgeNumber(5), { ok: true, value: 5 });
  assert.equal(decodePositiveForgeNumber('5').ok, false);
  assert.equal(decodePositiveForgeNumber(0).ok, false);
  // Whether a zero SHA suggests a branch deletion is route policy, not encoded by the format decoder.
  assert.deepEqual(decodeForgeCommitPrefix('0000000'), { ok: true, value: '0000000' });
  assert.deepEqual(decodeForgeCommitPrefix('aB3CdEf'), { ok: true, value: 'aB3CdEf' });
  assert.equal(decodeForgeCommitPrefix('abcdef').ok, false);
});
