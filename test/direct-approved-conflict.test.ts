// @ts-nocheck -- matches the shared direct-mode fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  API,
  BOT,
  botApproved,
  botMerge,
  buildBranches,
  commentsOf,
  ctx,
  movedEvent,
  okReview,
  pull,
  REVIEWER,
  repo,
  TIP,
  updates,
} from './helpers/direct.ts';

const approved = { id: 5, name: 'ai:approved' };
const conflicting = pull(34, { title: 'Fix 34', mergeable: false, labels: [approved] });
const update = 'POST ' + API + '/pulls/34/update';

for (const [title, mergeable] of [
  ['WIP: Fix 34', false],
  ['Fix 34', true],
]) {
  test(`approved ${title} (mergeable=${mergeable}) is not updated`, async () => {
    const { dispatcher, forgejo } = await buildBranches([conflicting]);
    await dispatcher.branchRefresher.refreshPull(movedEvent(), { ...conflicting, title, mergeable }, TIP);
    assert.equal(updates(forgejo).length, 0);
  });
}

test('approved conflict tries the forge first; HTTP 409 queues one conflict round', async () => {
  const { dispatcher, forgejo, jobs } = await buildBranches([conflicting], { [update]: { __status: 409 } });
  await dispatcher.branchRefresher.refreshPull(movedEvent(), conflicting, TIP);
  assert.equal(updates(forgejo).length, 1);
  assert.deepEqual(
    jobs.list().map((job) => job.label),
    ['pr:conflict'],
  );
});

test('successful update clears approval and only the rewritten head gets a review', async () => {
  const head = 'd'.repeat(40);
  const pulls = [conflicting];
  const { dispatcher, forgejo, jobs } = await buildBranches(
    pulls,
    {
      ...okReview(34),
      ['GET ' + API]: { default_branch: 'main' },
      ['GET ' + API + '/branches/main']: { commit: { id: TIP } },
      ['GET ' + API + '/pulls/34']: () => pulls[0],
      [update]: () => {
        pulls[0] = {
          ...conflicting,
          created_at: new Date(ctx.clock).toISOString(),
          merge_base: TIP,
          base: { ...conflicting.base, ref: 'main' },
          head: { ...conflicting.head, sha: head },
        };
        return {};
      },
      ['GET ' + API + '/issues/34/labels']: [approved],
      ['DELETE ' + API + '/issues/34/labels/5']: () => {
        pulls[0] = { ...pulls[0], labels: [] };
        return {};
      },
      ['GET ' + API + '/git/commits/' + head]: { created: '2026-11-15T12:00:00Z' },
      ['GET ' + API + '/commits/' + head + '/status']: { state: 'success', total_count: 1 },
    },
    { LABEL_ROUTES: JSON.stringify({ 'ci:success': { profile: REVIEWER, on: 'ci_success' } }) },
  );
  const event = movedEvent();
  await dispatcher.branchRefresher.refreshPull(event, conflicting, TIP);
  assert.equal(updates(forgejo).length, 1);
  assert.deepEqual(pulls[0].labels, []);
  assert.equal(jobs.list().length, 0);
  assert.equal(dispatcher.rounds({ ...event, issue: { number: 26 } }), 0);
  assert.equal((await dispatcher.merger.reviewOf(repo, 34, head)).ok, false);
  assert.equal(await dispatcher.sweep.pass(), 1);
  assert.deepEqual(
    jobs.list().map((job) => job.event.ci?.commit_sha),
    [head],
  );
  assert.equal(await dispatcher.sweep.pass(), 0);
});

test('approved green conflict on a configured bot branch is handed to a human without an update', async () => {
  const { dispatcher, forgejo } = await buildBranches(
    [],
    {
      ...botMerge({ number: 34, mergeable: false, merge_base: conflicting.merge_base }),
      ['GET ' + API + '/branches/main']: { commit: { id: TIP } },
    },
    { ...BOT, APPROVAL_GRACE_SECONDS: '0' },
  );
  const event = { ...botApproved(), repository: movedEvent().repository };
  assert.equal(await dispatcher.merger.handle(event), 'not_mergeable');
  assert.deepEqual(updates(forgejo), []);
  assert.match(commentsOf(forgejo).join('\n'), /A human has to look at it\./);
});
