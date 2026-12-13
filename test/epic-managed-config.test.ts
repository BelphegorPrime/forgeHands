import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

function readDirect(values: Record<string, string>) {
  const config = loadConfig(env(values));
  assert.equal(config.mode, 'direct');
  return config;
}

test('Epic managed repos is opt-in and accepts a normalized allowlisted repository on Forgejo and Gitea', () => {
  for (const forge of ['forgejo', 'gitea']) {
    assert.equal(readDirect({ FORGE: forge }).epicManagedRepos.size, 0);
    const config = readDirect({
      FORGE: forge,
      ALLOWED_REPOS: 'owner/repo',
      EPIC_MANAGED_REPOS: ' Owner/Repo,owner/repo ',
    });
    assert.deepEqual([...config.epicManagedRepos], ['owner/repo']);
    assert.throws(
      () => loadConfig(env({ FORGE: forge, EPIC_MANAGED_REPOS: 'other/repo' })),
      /EPIC_MANAGED_REPOS entry other\/repo is not in ALLOWED_REPOS/,
    );
  }
});

test('GitLab rejects Epic managed repos at startup without changing the disabled default', () => {
  const values = { FORGE: 'gitlab', ALLOWED_REPOS: 'owner/repo' };
  assert.equal(readDirect(values).epicManagedRepos.size, 0);
  assert.throws(
    () => loadConfig(env({ ...values, EPIC_MANAGED_REPOS: 'owner/repo' })),
    /EPIC_MANAGED_REPOS is supported only with FORGE=forgejo or FORGE=gitea/,
  );
});
