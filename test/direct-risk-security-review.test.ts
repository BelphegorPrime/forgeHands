// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The trusted risk-review verdict reader: an allowlisted reviewer comment that carries the exact tuple of the record.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { riskEvidenceLine } from '#src/agent/risk-review-line.js';
import { API, goodRoutes, mergerFor } from './helpers/direct.ts';

const HEAD = 'a'.repeat(40);
const BASE = 'c'.repeat(40);
const POLICY = 'd'.repeat(64);
const record = {
  repository: 'owner/hello',
  pullRequest: 34,
  head: HEAD,
  mergeBase: BASE,
  assessedAt: 1,
  policyRevision: POLICY,
  mode: 'advisory',
  severity: 'low',
  matchedRuleIds: [],
  gates: { requiredChecks: [], migrationProofChecks: [], securityReview: false, human: false },
  missingEvidence: [],
};

const evidence = (over = {}) => riskEvidenceLine({ head: HEAD, mergeBase: BASE, policyRevision: POLICY, ...over });

const review = (verdict, { at = '2026-11-15T11:00:00Z', login = 'security-bot', user, body } = {}) => ({
  created_at: at,
  user: user ?? { login },
  body: body ?? `## Security review: ${verdict}\n${evidence()}\n`,
});

async function run(comments, extra = {}) {
  const routes = goodRoutes({ ['GET ' + API + '/issues/34/comments']: comments });
  const { merger } = await mergerFor(routes, { SECURITY_REVIEWERS: 'security-bot', ...extra });
  return merger;
}

const review42 = () => run([review('OK')]);

test('risk security review: an allowlisted comment with the exact tuple says OK', async () => {
  const merger = await review42();
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), 'OK');
});

test('risk security review: an allowlisted comment with the exact tuple says CONCERNS', async () => {
  const merger = await run([review('CONCERNS')]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), 'CONCERNS');
});

test('risk security review: the latest valid comment decides, a later CONCERNS beats an earlier OK', async () => {
  const merger = await run([
    review('OK', { at: '2026-11-15T11:00:00Z' }),
    review('CONCERNS', { at: '2026-11-15T11:05:00Z' }),
  ]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), 'CONCERNS');
});

test('risk security review: the login is matched case-insensitively and a username works when login is absent', async () => {
  const byLogin = await run([review('OK', { login: 'Security-Bot' })]);
  assert.equal(await byLogin.riskSecurityReview('owner/hello', 34, record), 'OK');
  const byUsername = await run([review('OK', { user: { username: 'Security-Bot' } })]);
  assert.equal(await byUsername.riskSecurityReview('owner/hello', 34, record), 'OK');
});

test('risk security review: a short or prefix-only head is no evidence', async () => {
  const merger = await run([
    review('OK', { body: `## Security review: OK\n${evidence({ head: HEAD.slice(0, 8) })}\n` }),
  ]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: a tuple that only appears in prose is no evidence', async () => {
  const merger = await run([review('OK', { body: `## Security review: OK\nSee ${evidence()} for details.\n` })]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: a missing or wrong key is no evidence', async () => {
  const missing = `ForgeHands-Risk-Review: head=${HEAD} policy_revision=${POLICY}`;
  const wrong = `ForgeHands-Risk-Review: head=${HEAD} base=${BASE} policy_revision=${POLICY}`;
  for (const body of [missing, wrong]) {
    const merger = await run([review('OK', { body: `## Security review: OK\n${body}\n` })]);
    assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), null, body);
  }
});

test('risk security review: another policy revision or another merge base is no evidence', async () => {
  const otherPolicy = await run([
    review('OK', { body: `## Security review: OK\n${evidence({ policyRevision: 'e'.repeat(64) })}\n` }),
  ]);
  assert.equal(await otherPolicy.riskSecurityReview('owner/hello', 34, record), null);
  const otherBase = await run([
    review('OK', { body: `## Security review: OK\n${evidence({ mergeBase: 'e'.repeat(40) })}\n` }),
  ]);
  assert.equal(await otherBase.riskSecurityReview('owner/hello', 34, record), null);
  const otherHead = await run([
    review('OK', { body: `## Security review: OK\n${evidence({ head: 'e'.repeat(40) })}\n` }),
  ]);
  assert.equal(await otherHead.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: an ordinary worker or non-allowlisted login is no evidence', async () => {
  const merger = await run([review('OK', { login: 'openhands' })]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: a body with two different tuples is no evidence', async () => {
  const body = `## Security review: OK\n${evidence()}\n${evidence({ head: 'e'.repeat(40) })}\n`;
  const merger = await run([review('OK', { body })]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: a body with both OK and CONCERNS headers is no evidence', async () => {
  const body = `## Security review: OK\n## Security review: CONCERNS\n${evidence()}\n`;
  const merger = await run([review('OK', { body })]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: a later invalid comment does not override an earlier valid one', async () => {
  const merger = await run([
    review('OK', { at: '2026-11-15T11:00:00Z' }),
    review('CONCERNS', {
      at: '2026-11-15T11:05:00Z',
      body: `## Security review: CONCERNS\n${evidence({ policyRevision: 'e'.repeat(64) })}\n`,
    }),
  ]);
  assert.equal(await merger.riskSecurityReview('owner/hello', 34, record), 'OK');
});

test('risk security review: an unreadable forge answer or a non-array result is null, never a throw', async () => {
  const unreadable = await run({ __status: 500 });
  assert.equal(await unreadable.riskSecurityReview('owner/hello', 34, record), null);
  const notAnArray = await run({ comments: [] });
  assert.equal(await notAnArray.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: an empty or missing SECURITY_REVIEWERS is null', async () => {
  const empty = await run([review('OK')], { SECURITY_REVIEWERS: '' });
  assert.equal(await empty.riskSecurityReview('owner/hello', 34, record), null);
  const missing = await run([review('OK')], { SECURITY_REVIEWERS: undefined });
  assert.equal(await missing.riskSecurityReview('owner/hello', 34, record), null);
});

test('risk security review: the legacy securityReview is unchanged for a legacy comment', async () => {
  const legacy = {
    created_at: '2026-11-15T11:00:00Z',
    user: { login: 'security-bot' },
    body: '## Security review: OK\nCommit cafe0000: ' + 'evidence '.repeat(40),
  };
  const merger = await run([legacy]);
  assert.equal(await merger.securityReview('owner/hello', 34, 'cafe0000cafe'), 'OK');
  assert.equal(
    await merger.riskSecurityReview('owner/hello', 34, record),
    null,
    'no risk evidence line is no risk verdict',
  );
});
