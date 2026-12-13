// What the core may ask of a forge instead of its name.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forgeTraits } from '../src/forge/traits.ts';
import { collectDigest } from '../src/notify/digest.ts';
import { pullUrl } from '../src/notify/index.ts';
import { forgeItemUrl } from '../src/server/forge-links.ts';

const access = { url: 'https://forge.example', token: 'tok' };
const configOf = (forge: 'forgejo' | 'gitea' | 'gitlab') => ({ forge, forgeAccess: access }) as never;

test('a GitLab ticket asks the same things as Forgejo where the capability is the same: clone address, token secret and gates', () => {
  const [forgejo, gitea, gitlab] = (['forgejo', 'gitea', 'gitlab'] as const).map((kind) =>
    forgeTraits({ forge: kind }),
  );
  // The same clone address form and the same secret name for the agent, on every forge.
  for (const traits of [forgejo, gitea, gitlab]) {
    assert.equal(traits.cloneUrl('https://forge.example', 'owner/repo'), 'https://forge.example/owner/repo.git');
    assert.equal(traits.tokenSecret, 'FORGEJO_TOKEN');
  }
  // The same capabilities decide the same way: Gitea reads a scope baseline like Forgejo, GitLab does not.
  assert.equal(gitea.scopeBaseline, forgejo.scopeBaseline);
  assert.equal(gitea.plannerCompletion, forgejo.plannerCompletion);
  assert.notEqual(gitlab.scopeBaseline, forgejo.scopeBaseline);
  assert.equal(gitlab.plannerCompletion, false);
});

test('only Forgejo detects a scope hand-back completely', () => {
  assert.deepEqual(
    (['forgejo', 'gitea', 'gitlab'] as const).map((kind) => forgeTraits({ forge: kind }).scopeHandback),
    [true, false, false],
  );
});

test('the web address of an issue or a pull request has the form of its forge', () => {
  assert.equal(pullUrl(configOf('forgejo'), 'o/r', 3), 'https://forge.example/o/r/pulls/3');
  assert.equal(pullUrl(configOf('gitea'), 'o/r', 3), 'https://forge.example/o/r/pulls/3');
  assert.equal(pullUrl(configOf('gitlab'), 'o/r', 3), 'https://forge.example/o/r/-/merge_requests/3');
  assert.equal(forgeItemUrl(configOf('forgejo'), 'o/r', 'issue', 4), 'https://forge.example/o/r/issues/4');
  assert.equal(forgeItemUrl(configOf('gitlab'), 'o/r', 'issue', 4), 'https://forge.example/o/r/-/issues/4');
});

const waiting = [{ repository: 'o/r', issue: 1, pr: 3, since: 0, reason: 'review' }];
const digestLinks = (config: unknown) =>
  collectDigest(
    config as never,
    { list: () => [{ key: 'o/r#1:ai', status: 'running', event: {} }], closedTickets: () => new Set() } as never,
    waiting,
    new Map(),
    1000,
  ).waiting.map((item) => item.url);

test('a trailing slash in FORGE_URL gives the same pull request link in a hand-over and in the digest', () => {
  const slashed = { forge: 'forgejo', forgeAccess: { ...access, url: 'https://forge.example/' } };
  assert.equal(pullUrl(slashed as never, 'o/r', 3), 'https://forge.example/o/r/pulls/3');
  assert.deepEqual(digestLinks(slashed), [pullUrl(slashed as never, 'o/r', 3)]);
});

test('a GitLab digest links a waiting merge request by its number', () => {
  assert.deepEqual(digestLinks(configOf('gitlab')), ['https://forge.example/o/r/-/merge_requests/3']);
});
