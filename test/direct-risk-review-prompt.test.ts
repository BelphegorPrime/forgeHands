// @ts-nocheck -- fixtures are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The security review prompt of an enforced risk assessment: it must carry the canonical evidence line, and its
// clone directory must not collide with a legacy security review of the same head.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrompt, workspaceName } from '../src/agent/prompt.ts';
import { riskEvidenceLine } from '../src/agent/risk-review-line.ts';
import { loadConfig } from '../src/config.ts';
import { ciEvent, env, sensitiveRoutes, withMerge } from './helpers/direct.ts';

const HEAD = 'a'.repeat(40);
const MERGE_BASE = 'b'.repeat(40);
const REVISION = 'c'.repeat(64);
const risk = { head: HEAD, merge_base: MERGE_BASE, policy_revision: REVISION };

const sensitiveConfig = () => loadConfig(env(withMerge({ LABEL_ROUTES: sensitiveRoutes() })));

const sensitiveEvent = (extra = {}) => ({
  ...ciEvent('success', { sha: HEAD }),
  type: 'ci.sensitive',
  label: 'sensitive:review',
  ...extra,
});

const promptFor = (event) => buildPrompt(event, sensitiveConfig(), null, []);

test('the legacy sensitive prompt carries no risk evidence line', () => {
  const text = promptFor(sensitiveEvent());
  assert.ok(text.includes('## Security review: OK` or `## Security review: CONCERNS'));
  assert.ok(!text.includes('ForgeHands-Risk-Review'));
});

test('the risk prompt asks for the exact evidence line once with the full tuple', () => {
  const text = promptFor(sensitiveEvent({ risk_review: risk }));
  const line = riskEvidenceLine({ head: HEAD, mergeBase: MERGE_BASE, policyRevision: REVISION });
  assert.equal(
    text.split(line).length - 1,
    1,
    'the canonical line appears exactly once: ' +
      `ForgeHands-Risk-Review: head=${HEAD} merge_base=${MERGE_BASE} policy_revision=${REVISION}`,
  );
  assert.match(text, /character for character/);
  assert.match(text, /a comment without it is ignored/);
});

test('a null merge base prints merge_base=none', () => {
  const text = promptFor(sensitiveEvent({ risk_review: { ...risk, merge_base: null } }));
  assert.ok(
    text.includes(`ForgeHands-Risk-Review: head=${HEAD} merge_base=none policy_revision=${REVISION}`),
    'a null merge base is printed as none',
  );
});

test('the risk workspace name separates policy revisions for the same head', () => {
  const first = workspaceName(sensitiveEvent({ risk_review: risk }));
  const second = workspaceName(sensitiveEvent({ risk_review: { ...risk, policy_revision: 'd'.repeat(64) } }));
  assert.equal(
    first,
    'owner-hello-issue-26-risk-' + HEAD.slice(0, 8) + '-' + REVISION.slice(0, 8),
    'risk name was ' + first,
  );
  assert.notEqual(first, second, 'a different policy revision gets a different clone directory');
});

test('the legacy security workspace name is unchanged', () => {
  const legacy = workspaceName(sensitiveEvent());
  assert.equal(legacy, 'owner-hello-issue-26-security-' + HEAD.slice(0, 8), 'legacy name was ' + legacy);
  assert.notEqual(
    workspaceName(sensitiveEvent({ risk_review: risk })),
    workspaceName(sensitiveEvent()),
    'a risk review never reuses the legacy security directory',
  );
});
