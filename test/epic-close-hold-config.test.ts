import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

function readDirect(values: Record<string, string>) {
  const config = loadConfig(env(values));
  assert.equal(config.mode, 'direct');
  return config;
}

test('Epic close hold is opt-in and accepts a normalized allowlisted repository on Forgejo and Gitea', () => {
  for (const forge of ['forgejo', 'gitea']) {
    assert.equal(readDirect({ FORGE: forge }).epicCloseHoldRepos.size, 0);
    const config = readDirect({
      FORGE: forge,
      ALLOWED_REPOS: 'owner/repo',
      EPIC_CLOSE_HOLD_REPOS: ' Owner/Repo,owner/repo ',
    });
    assert.deepEqual([...config.epicCloseHoldRepos], ['owner/repo']);
    assert.throws(() => loadConfig(env({ FORGE: forge, EPIC_CLOSE_HOLD_REPOS: 'other/repo' })), /not in ALLOWED_REPOS/);
  }
});

test('GitLab rejects Epic close hold at startup without changing the disabled default', () => {
  const values = { FORGE: 'gitlab', ALLOWED_REPOS: 'owner/repo' };
  assert.equal(readDirect(values).epicCloseHoldRepos.size, 0);
  assert.throws(
    () => loadConfig(env({ ...values, EPIC_CLOSE_HOLD_REPOS: 'owner/repo' })),
    /EPIC_CLOSE_HOLD_REPOS is supported only with FORGE=forgejo or FORGE=gitea/,
  );
});
