import assert from 'node:assert/strict';
import test from 'node:test';
import { decodePlanAgentAnswer, releasePlanAgentInput } from '#src/release/plan-generator.js';
import { parseReleasePlanRequest } from '#src/release/plan-request.js';
import type { Forge } from '#src/types/forge.js';

const repository = 'marcel/forgehands';
const commit = 'a'.repeat(40);
const manifest = Buffer.from(JSON.stringify({ name: 'forgehands', version: '1.3.2' })).toString('base64');

// A fake forge that answers only the methods the release plan may call. Anything else throws, so a raw path cannot sneak through.
function fakeForge(overrides: Partial<Record<string, unknown>> = {}): Forge {
  const calls: string[] = [];
  const base = {
    kind: 'forgejo',
    async getRepository(repo: string) {
      calls.push('getRepository:' + repo);
      return { full_name: repository, default_branch: 'main' };
    },
    async branchTip(repo: string, branch: string) {
      calls.push('branchTip:' + repo + ':' + branch);
      return commit;
    },
    async readFile(repo: string, path: string, ref: string) {
      calls.push('readFile:' + path + '@' + ref);
      if (path === 'package.json') return { sha: 'b'.repeat(40), content: manifest };
      return null;
    },
    async listIssues() {
      calls.push('listIssues');
      return [
        { number: 5, title: 'Add review history', body: 'Body', state: 'open' },
        { number: 6, title: 'A pull request', body: '', state: 'open', pull_request: {} },
        { number: 17, title: 'The plan itself', body: '', state: 'open' },
      ];
    },
    async agentLogin() {
      return 'forgehands-bot';
    },
    calls,
    ...overrides,
  };
  return base as unknown as Forge;
}

const request = parseReleasePlanRequest(
  'Version: 1.4.0\nTheme: review\nMax features: 3\nOff limits: API\nBreaking: no',
);
if (request.status !== 'parsed') assert.fail('the fixture request must parse');
const plan = { repository, issue: 17, request: request.request };

test('the release plan reads its inputs through Forge methods and lists the open tickets only', async () => {
  const forge = fakeForge();
  const input = await releasePlanAgentInput(forge, plan);
  assert.equal(input.commit, commit);
  assert.equal(input.baseline, '1.3.2');
  assert.deepEqual(
    input.prompt.includes('"number":5') &&
      !input.prompt.includes('"number":6') &&
      !input.prompt.includes('"number":17'),
    true,
  );
  assert.deepEqual((forge as unknown as { calls: string[] }).calls.slice(0, 2), [
    'getRepository:' + repository,
    'branchTip:' + repository + ':main',
  ]);
});

test('the release plan refuses a repository whose full name is not the one it was asked for', async () => {
  const forge = fakeForge({
    async getRepository() {
      return { full_name: 'someone/else', default_branch: 'main' };
    },
  });
  await assert.rejects(releasePlanAgentInput(forge, plan), /release plan repository is not verified/);
});

test('the release plan refuses a forge that cannot read files, so it never falls back to a raw path', async () => {
  const forge = fakeForge({ readFile: undefined });
  await assert.rejects(releasePlanAgentInput(forge, plan), /release plan forge cannot read/);
});

test('a breaking proposal on a minor plan is kept only when the proposal is on and the plan allows breaking changes', () => {
  const answer = (breakingAllowed: boolean, version: string, proposeNextMajor: boolean) => {
    const plan = {
      repository,
      issue: 17,
      request: { version, theme: 'reviews', maxFeatures: 4, offLimits: 'API', breakingAllowed, targetDate: undefined },
    } as const;
    const features = [
      { title: 'Review history', reason: 'Reason', size: 'M', breaking: false },
      { title: 'Simpler review API', reason: 'Reason', size: 'S', breaking: true },
    ];
    const text = 'FORGEHANDS_RELEASE_PLAN_V1\n' + JSON.stringify({ features });
    return decodePlanAgentAnswer(text, plan as never, '1.3.2', proposeNextMajor).length;
  };
  assert.equal(answer(false, '1.4.0', false), 1);
  assert.equal(answer(true, '1.4.0', false), 1);
  assert.equal(answer(true, '1.4.0', true), 2);
  assert.equal(answer(true, '2.0.0', false), 2);
});
