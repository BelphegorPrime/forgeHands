import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { materializeReleasePlan } from '#src/release/plan-materialize.js';
import { parseReleasePlanRequest } from '#src/release/plan-request.js';
import { bindReleasePlanProposal } from '#src/release/plan-selection.js';

test('approved tickets share one milestone and dependencies; replay cannot create them twice', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-release-plan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const request = parseReleasePlanRequest(
    'Version: 1.4.0\nTheme: review\nMax features: 3\nOff limits: API\nBreaking: no',
  );
  if (request.status !== 'parsed') assert.fail();
  const identity = { repository: 'marcel/forgehands', issue: 17 };
  const features = ['Review history', 'Streamlined docs', 'Review telemetry'].map((title) => ({
    title,
    reason: 'Reason',
    size: 'M',
    breaking: false,
  }));
  const bound = bindReleasePlanProposal({ ...identity, request: request.request, baseline: '1.3.2', features });
  if (bound.status !== 'proposed') assert.fail();
  const dependencies = new Set<number>();
  const writes: string[] = [];
  let lost = false;
  const input: Parameters<typeof materializeReleasePlan>[0] = {
    enabled: true,
    dryRun: false,
    directory,
    bound,
    signedSelection: { ...identity, body: '/forgehands plan select ' + bound.digest + ' f1,f3' },
    proposeNextMajor: false,
    forge: {
      readParent: async () => ({ number: 17, state: 'open' }),
      ensureMilestone: async (repo, version) => {
        assert.equal(repo, identity.repository);
        assert.equal(version, '1.4.0');
        return 23;
      },
      createMilestonedIssue: async (repo, title, body, milestone) => {
        assert.equal(repo, identity.repository);
        assert.equal(milestone, 23);
        assert.match(body, /^Part of #17\n/);
        writes.push(title);
        if (lost) throw Error('lost fixture response');
        return 100 + writes.length;
      },
      dependencies: async () => [...dependencies],
      addDependency: async (repo, issue, id) => {
        assert.equal(repo, identity.repository);
        assert.equal(issue, 17);
        dependencies.add(id);
      },
    },
  };
  assert.equal((await materializeReleasePlan({ ...input, dryRun: true })).status, 'blocked');
  assert.equal(writes.length, 0);
  assert.deepEqual(await materializeReleasePlan(input), { status: 'materialized', milestone: 23, tickets: [101, 102] });
  assert.deepEqual(await materializeReleasePlan(input), { status: 'materialized', milestone: 23, tickets: [101, 102] });
  assert.deepEqual(writes, ['Review history', 'Review telemetry']);
  assert.deepEqual([...dependencies], [101, 102]);
  assert.equal(
    (
      await materializeReleasePlan({
        ...input,
        signedSelection: { ...input.signedSelection, body: '/forgehands plan select ' + bound.digest + ' f2' },
      })
    ).status,
    'blocked',
  );

  const pendingDir = await mkdtemp(join(directory, 'pending-'));
  lost = true;
  assert.equal((await materializeReleasePlan({ ...input, directory: pendingDir })).status, 'blocked');
  assert.equal(writes.length, 3);
  assert.deepEqual(await materializeReleasePlan({ ...input, directory: pendingDir }), {
    status: 'blocked',
    reason: 'release_plan_feature_unconfirmed',
  });
  assert.equal(writes.length, 3);
});

test('a breaking feature selected in a minor plan creates its tickets in the proposed major milestone', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-release-plan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const request = parseReleasePlanRequest(
    'Version: 1.4.0\nTheme: review\nMax features: 2\nOff limits: API\nBreaking: yes',
  );
  if (request.status !== 'parsed') assert.fail();
  const identity = { repository: 'marcel/forgehands', issue: 17 };
  const features = [
    { title: 'Review history', reason: 'Reason', size: 'M', breaking: false },
    { title: 'Simpler review API', reason: 'Reason', size: 'S', breaking: true },
  ];
  const bound = bindReleasePlanProposal({ ...identity, request: request.request, baseline: '1.3.2', features });
  if (bound.status !== 'proposed') assert.fail();
  const milestones: string[] = [];
  const bodies: string[] = [];
  const dependencies = new Set<number>();
  const result = await materializeReleasePlan({
    enabled: true,
    dryRun: false,
    directory,
    bound,
    signedSelection: { ...identity, body: '/forgehands plan select ' + bound.digest + ' f1,f2' },
    proposeNextMajor: true,
    forge: {
      readParent: async () => ({ number: 17, state: 'open' }),
      ensureMilestone: async (_repo, version) => {
        milestones.push(version);
        return 24;
      },
      createMilestonedIssue: async (_repo, _title, body) => {
        bodies.push(body);
        return 200 + bodies.length;
      },
      dependencies: async () => [...dependencies],
      addDependency: async (_repo, _issue, id) => {
        dependencies.add(id);
      },
    },
  });
  assert.deepEqual(result, { status: 'materialized', milestone: 24, tickets: [201, 202] });
  assert.deepEqual(milestones, ['2.0.0']);
  assert.match(bodies[1], /Release target: 2\.0\.0 \(major proposed: a selected feature is breaking\)/);
  assert.match(bodies[0], /Release target: 2\.0\.0 \(major proposed/);
});
