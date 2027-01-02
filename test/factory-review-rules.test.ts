// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.
// The review rules of a factory profile (README, "Factory profiles"): fewer follow-up rounds, and a security review every merge needs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { CheckRegistry } from '#src/runtime/extensions.js';
import { buildStatus } from '#src/server/status.js';
import {
  API,
  approvedEvent,
  buildSensitive,
  CHANGES,
  ciEvent,
  ctx,
  ESCALATE,
  env,
  escalating,
  build,
  goodRoutes,
  mergerFor,
  prEvent,
  quiet,
  REVIEWER,
  SECURITY,
  sensitiveRoutes,
  starts,
  VERDICT_OK,
  withMerge,
} from './helpers/direct.ts';

const HEAD = 'cafe0000cafe'.padEnd(40, '0');
const factories = (profile, repository = 'owner/hello') =>
  parseFactoryProfiles(
    { profiles: [{ id: 'standard', version: 1, ...profile }], factories: [{ repository, profile: 'standard' }] },
    new CheckRegistry(),
  );

async function rounds(t, count) {
  for (let n = 0; n < count; n++) {
    assert.equal((await t.dispatcher.enqueue(prEvent([], { sender: { login: 'openhands' } }))).status, 'queued');
    await t.dispatcher.tick();
    ctx.states[t.jobs.list().at(-1).conversation_id] = 'finished';
    await t.dispatcher.tick();
  }
}

test('a profile lowers the follow-up rounds of its repository, and the last of them is the one that escalates', async () => {
  const t = await build(escalating());
  t.config.factoryProfiles = factories({ max_rounds: 2 });
  await rounds(t, 2);
  assert.deepEqual(
    starts().map((call) => call.body.agent_profile_id),
    [CHANGES, ESCALATE],
  );
  assert.equal((await t.dispatcher.enqueue(prEvent())).status, 'rounds_exceeded');
  const [issue] = buildStatus({ config: t.config, jobs: t.jobs, now: ctx.clock }).issues;
  assert.equal(issue.max_rounds, 2);
  assert.match(issue.state, /rounds used up \(2\/2\)/);
});

test('a profile never raises MAX_ROUNDS, and another repository keeps it', async () => {
  const t = await build(escalating({ MAX_ROUNDS: '2', ESCALATE_FROM_ROUND: '2' }));
  const limit = () => t.dispatcher.limitFor(prEvent(), 'pull_request');
  t.config.factoryProfiles = factories({ max_rounds: 9 });
  assert.equal(limit(), 2);
  t.config.factoryProfiles = factories({ max_rounds: 1 }, 'owner/other');
  assert.equal(limit(), 2);
  assert.equal(buildStatus({ config: t.config, jobs: t.jobs, now: ctx.clock }).limits.max_rounds, 2);
});

test('a profile lowers the fix rounds of a dependency update too, but not the conflict rounds', async () => {
  const t = await build(escalating({ BOT_FIX_ROUNDS: '2', CONFLICT_ROUNDS: '3' }));
  t.config.factoryProfiles = factories({ max_rounds: 1 });
  assert.equal(t.dispatcher.limitFor({ ...prEvent(), bot: true }, 'ci_failure'), 1);
  assert.equal(t.dispatcher.limitFor(prEvent(), 'conflict'), 3);
});

const required = factories({ security_review: true });

test('a profile that requires the security review starts one for a commit without a protected path', async () => {
  const t = await buildSensitive(['README.md']);
  t.config.factoryProfiles = required;
  await t.dispatcher.enqueue(ciEvent('success'));
  await t.dispatcher.tick();
  const body = starts()
    .map((call) => call.body)
    .find((entry) => entry.agent_profile_id === SECURITY);
  const text = body.initial_message.content[0].text;
  assert.match(text, /its repository requires a security review of every pull request/);
  assert.doesNotMatch(text, /changes protected paths|A human merges it after you/);
  assert.equal(t.jobs.list().filter((job) => job.label === 'sensitive:review').length, 1);
});

const signed = (word, login = REVIEWER, sha = HEAD) => ({
  created_at: '2026-11-15T12:00:00Z',
  user: { login },
  body: '## Security review: ' + word + '\n\nCommit ' + sha.slice(0, 8),
});
async function approved({ comments = [], extra = {}, profiles = required } = {}) {
  const t = await mergerFor(
    goodRoutes({
      ['GET ' + API + '/pulls/34']: {
        state: 'open',
        merged: false,
        mergeable: true,
        title: 'Fix it',
        head: { ref: 'ai/issue-26', sha: HEAD },
        base: { ref: 'main', sha: 'b'.repeat(40) },
        labels: [{ name: 'ai:approved' }],
      },
      ['GET ' + API + '/commits/' + HEAD + '/status']: { state: 'success', total_count: 2 },
      ['GET ' + API + '/pulls/34/files']: [{ filename: 'README.md' }],
      ['GET ' + API + '/git/commits/' + HEAD]: { created: '2026-11-15T10:00:00Z' },
      ['GET ' + API + '/issues/34/comments']: [
        { created_at: '2026-11-15T11:00:00Z', user: { login: 'openhands' }, body: VERDICT_OK },
        ...comments,
      ],
    }),
    { SECURITY_REVIEWERS: REVIEWER, ...extra },
  );
  t.config.factoryProfiles = profiles;
  const remarks = () =>
    t.forgejo.calls
      .filter((call) => call.method === 'POST' && call.path === API + '/issues/34/comments')
      .map((call) => call.body.body);
  return {
    ...t,
    remarks,
    merged: () => t.forgejo.wrote().includes('POST /pulls/34/merge'),
    run: () => t.merger.handle(approvedEvent()),
  };
}

test('an approved pull request merges only after a trusted security review of this commit said OK', async () => {
  const ok = await approved({ comments: [signed('OK')] });
  assert.equal(await ok.run(), 'merged');
  for (const [comments, why] of [
    [[], /there is no trusted security review of this commit/],
    [[signed('OK', 'openhands')], /there is no trusted security review/],
    [[signed('OK', REVIEWER, 'deadbeef')], /there is no trusted security review/],
    [[signed('CONCERNS')], /has CONCERNS/],
  ]) {
    const t = await approved({ comments });
    assert.equal(await t.run(), 'factory_security_review');
    assert.equal(await t.run(), 'factory_security_review');
    assert.equal(t.merged(), false);
    assert.equal(t.remarks().length, 1, 'one comment per head and reason');
    assert.match(t.remarks()[0], why);
  }
});

test('the merge waits without a comment while the security review of the commit runs', async () => {
  const t = await approved();
  t.merger.securityPending = () => true;
  assert.equal(await t.run(), 'awaiting_security_review');
  assert.deepEqual(t.remarks(), []);
  assert.equal(t.merged(), false);
});

test('without SECURITY_REVIEWERS no comment counts as the required security review', async () => {
  const t = await approved({ comments: [signed('OK')], extra: { SECURITY_REVIEWERS: '' } });
  assert.equal(await t.run(), 'factory_security_review');
});

test('a repository whose profile does not ask for the security review merges as before', async () => {
  for (const profiles of [null, factories({}), factories({ security_review: true }, 'owner/other')])
    assert.equal(await (await approved({ profiles })).run(), 'merged');
});

test('a profile that requires the security review stops the start when no one can give it', () => {
  const routes = JSON.parse(sensitiveRoutes());
  const own = { ...routes, 'sensitive:review': { ...routes['sensitive:review'], forgejo_token_secret: 'SEC_TOKEN' } };
  const start = (labelRoutes, extra = {}, profiles = required) => {
    const values = env(
      withMerge({
        LABEL_ROUTES: JSON.stringify(labelRoutes),
        SECURITY_REVIEWERS: 'sec-bot',
        AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SEC_TOKEN',
        SEC_TOKEN: 'another-secret-value',
        ...extra,
      }),
    );
    return loadConfig(values, quiet, values, { factoryProfiles: profiles });
  };
  assert.equal(start(own).factoryProfiles, required);
  assert.throws(
    () => start(own, { SECURITY_REVIEWERS: '' }),
    /owner\/hello requires a security review and needs SECURITY_/,
  );
  assert.throws(() => start(routes), /needs "forgejo_token_secret"/);
  const { 'sensitive:review': _, ...none } = own;
  assert.throws(() => start(none), /needs a sensitive_review route/);
  assert.throws(
    () => start(own, {}, factories({ security_review: true, allowed_tiers: ['free'] })),
    /the tier of its sensitive_review route in allowed_tiers/,
  );
});
