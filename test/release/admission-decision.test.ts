import assert from 'node:assert/strict';
import { test } from 'node:test';
import { denyRelease, releaseDecision } from '../../src/agent/release-admission.ts';
import { loadConfig } from '../../src/config.ts';
import { env, repo, WORKER } from '../helpers/direct.ts';

function directConfig(extra: Record<string, string | undefined> = {}) {
  const all = env({
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: WORKER, tier: 'free' },
      'ai:release': { profile: WORKER, tier: 'strong', on: 'release' },
    }),
    HUMAN_LOGIN: 'marcel',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
    ...extra,
  });
  const config = loadConfig(all);
  assert.equal(config.mode, 'direct');
  return config as Extract<typeof config, { mode: 'direct' }>;
}

const evidence = {
  repository: repo,
  issue: 4,
  label: 'ai:release',
  login: 'marcel',
  deliveryId: 'delivery-1',
};

test('releaseDecision authorizes only an explicitly allowed release sender', () => {
  const config = directConfig({
    RELEASE_ALLOWED_SENDERS: 'alice',
    ALLOWED_SENDERS: 'alice,bob,marcel',
  });
  assert.equal(releaseDecision(config, { ...evidence, login: 'marcel' }), 'authorized');
  assert.equal(releaseDecision(config, { ...evidence, login: 'ALICE' }), 'authorized');
  assert.equal(releaseDecision(config, { ...evidence, login: 'bob' }), 'unauthorized');
  assert.equal(releaseDecision(config, { ...evidence, login: '' }), 'unauthorized');
  assert.equal(releaseDecision(config, { ...evidence, login: undefined as unknown as string }), 'unauthorized');

  const excluded = directConfig({
    RELEASE_ALLOWED_SENDERS: 'alice',
    ALLOWED_SENDERS: 'marcel',
  });
  assert.equal(releaseDecision(excluded, { ...evidence, login: 'alice' }), 'unauthorized');
  assert.equal(releaseDecision(config, { ...evidence, repository: 'other/repo' }), 'ignore');
  assert.equal(releaseDecision(config, { ...evidence, label: 'ai:ready' }), 'ignore');
  assert.equal(releaseDecision(config, { ...evidence, repository: repo.toUpperCase(), login: 'ALICE' }), 'authorized');
});

type ForgeCall =
  | {
      method: 'removeLabel';
      repository: string;
      issue: number;
      label: { id: string | number; name: string };
      on: string | undefined;
    }
  | { method: 'addComment'; repository: string; issue: number; body: string; on: string | undefined };

function fakeForge(options: { failRemove?: boolean } = {}) {
  const calls: ForgeCall[] = [];
  const forge = {
    labelsOf: async () => [
      { id: 18, name: evidence.label },
      { id: 21, name: 'ai:ready' },
    ],
    removeLabel: async (
      repository: string,
      issue: number,
      label: { id: string | number; name: string },
      on?: string,
    ) => {
      calls.push({ method: 'removeLabel', repository, issue, label, on });
      if (options.failRemove) throw new Error('remove failed');
    },
    addComment: async (repository: string, issue: number, body: string, on?: string) => {
      calls.push({ method: 'addComment', repository, issue, body, on });
    },
  };
  return { calls, forge };
}

test('denyRelease removes only the release label and posts one denial comment', async () => {
  const { calls, forge } = fakeForge();
  const errors: unknown[][] = [];
  await denyRelease(
    {
      forge: forge as never,
      logger: { error: (...args: unknown[]) => errors.push(args) },
    },
    evidence,
  );

  assert.deepEqual(errors, []);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['removeLabel', 'addComment'],
  );
  assert.deepEqual(calls[0], {
    method: 'removeLabel',
    repository: evidence.repository,
    issue: evidence.issue,
    label: { id: 18, name: evidence.label },
    on: 'issue',
  });
  assert.equal(calls[1].method, 'addComment');
  if (calls[1].method === 'addComment') {
    assert.match(
      calls[1].body,
      /^This comment was created by an AI agent \(ForgeHands\) on behalf of the repository operator\./,
    );
    assert.match(calls[1].body, /label .* removed.* not authorized/i);
    assert.match(calls[1].body, /RELEASE_ALLOWED_SENDERS/);
    assert.doesNotMatch(calls[1].body, /marcel/);
  }
});

test('denyRelease still comments when removing the label fails', async () => {
  const { calls, forge } = fakeForge({ failRemove: true });
  const errors: unknown[][] = [];
  await denyRelease(
    {
      forge: forge as never,
      logger: { error: (...args: unknown[]) => errors.push(args) },
    },
    evidence,
  );

  assert.deepEqual(
    calls.map((call) => call.method),
    ['removeLabel', 'addComment'],
  );
  assert.equal(errors.length, 1);
  assert.match(calls[1].method === 'addComment' ? calls[1].body : '', /label removal was not confirmed/);
});
