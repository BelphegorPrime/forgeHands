import assert from 'node:assert/strict';
import test from 'node:test';
import { forgejoTransport } from '../../src/forge/forgejo/index.ts';
import { createReleasePlanForge } from '../../src/forge/forgejo/release-plan.ts';

test('verify the exact milestone; concurrent starts and a lost response do not cause another create', async () => {
  const repo = 'marcel/forgehands';
  const base = 'https://forgejo.fixture/api/v1/repos/' + repo;
  let exists = false;
  let posts = 0;
  let issuePosts = 0;
  let closed = false;
  const forge = createReleasePlanForge(
    forgejoTransport(
      {
        forgeAccess: { url: 'https://forgejo.fixture', token: 'fixture-only' },
        timeoutMs: 2000,
        dryRun: false,
        dryRunRepos: new Set(),
      },
      async (url, init) => {
        assert.equal(init?.redirect, 'error');
        assert.equal(new Headers(init?.headers).get('authorization'), 'token fixture-only');
        const row = { id: 915, title: '1.4.0', state: closed ? 'closed' : 'open' };
        if (String(url) === base + '/milestones/1.4.0' && init?.method === 'GET')
          return exists ? Response.json(row) : new Response(null, { status: 404 });
        if (String(url) === base + '/milestones' && init?.method === 'POST') {
          posts++;
          assert.deepEqual(JSON.parse(String(init.body)), { title: '1.4.0', state: 'open' });
          exists = true;
          throw new Error('lost fixture response');
        }
        assert.equal(String(url), base + '/issues');
        assert.equal(init?.method, 'POST');
        issuePosts++;
        assert.deepEqual(JSON.parse(String(init?.body)), {
          title: 'Add review history',
          body: 'Only after selection.',
          milestone: 915,
        });
        return Response.json({ number: 111, title: 'Add review history', state: 'open', milestone: { id: 915 } });
      },
    ),
  );
  for (const version of ['v1.4.0', '1.4.0-rc.2', '../1.4.0'])
    await assert.rejects(forge.ensureMilestone(repo, version));
  assert.deepEqual(
    await Promise.all([forge.ensureMilestone(repo, '1.4.0'), forge.ensureMilestone(repo, '1.4.0')]),
    [915, 915],
  );
  assert.equal(await forge.ensureMilestone(repo, '1.4.0'), 915);
  assert.equal(posts, 1);
  assert.equal(await forge.createMilestonedIssue(repo, 'Add review history', 'Only after selection.', 915), 111);
  assert.equal(issuePosts, 1);
  closed = true;
  await assert.rejects(forge.ensureMilestone(repo, '1.4.0'), /milestone_unverified/);
  assert.equal(posts, 1);
});
