import assert from 'node:assert/strict';
import test from 'node:test';
import { collectRcSuite, runRcRolloutE2e } from '../tools/rc-rollout-e2e.ts';

const id = {
  containerId: 'a'.repeat(64),
  repository: 'test/isolated',
  runId: 'fixture-run',
  version: '1.0.0-rc.9',
};
const scenarioNames = ['normal-delivery', 'revert-on-red'];
const at = (time: number) => new Date(time).toISOString();
const start = 1_000;
const running = { trigger: 'manual', since: at(start) };
const results = scenarioNames.map((scenario) => ({ scenario, at: at(1_100), ok: true, cleanup: 'ok' }));
const last = { version: id.version, at: at(1_200), trigger: 'manual', error: null, results };
const response = (active: unknown, outcome: unknown, repository = id.repository) => ({
  status: 200,
  e2e: { version: id.version, scenarios: scenarioNames, repository, running: active, last: outcome },
});
const accepted = { status: 202, scenarios: scenarioNames };
const older = { ...last, at: at(start - 100) };

async function collect(replies: unknown[], now = [start - 1, start + 1, 1_300]) {
  const calls: string[] = [];
  const observed = await collectRcSuite(
    async (method) => {
      calls.push(method);
      assert.ok(replies.length, 'unexpected extra request');
      return replies.shift();
    },
    id,
    async () => {},
    () => {
      assert.ok(now.length);
      return now.shift()!;
    },
  );
  return { observed, calls };
}

test('operator E2E uses one POST and follows a fresh running and completed suite', async () => {
  const out = await collect([response(null, older), accepted, response(running, older), response(null, last)]);
  assert.deepEqual(out.calls, ['GET', 'POST', 'GET', 'GET']);
  assert.deepEqual(out.observed, {
    id: id.runId,
    containerId: id.containerId,
    startedAt: start,
    finishedAt: 1_200,
    error: null,
    results,
  });
});

test('operator E2E refuses a wrong repository, another active run or a rejected POST', async () => {
  for (const replies of [
    [response(null, older, 'prod/real-work')],
    [response(running, older)],
    [response(null, older), { status: 409 }],
    [response(null, older), { status: 202, scenarios: ['normal-delivery'] }],
  ])
    await assert.rejects(collect(replies), /rc_e2e_unverified/);
});

test('operator E2E rejects an unobserved, stale, replaced or unattributable run', async () => {
  for (const replies of [
    [response(null, older), accepted, response(null, last)],
    [response(null, older), accepted, response({ ...running, since: at(500) }, older)],
    [response(null, older), accepted, response(running, older), response(null, older)],
    [response(null, older), accepted, response(running, older), response(null, { ...last, trigger: 'start' })],
    [
      response(null, older),
      accepted,
      response(running, older),
      response(null, { ...last, results: [{ ...results[0], at: at(300) }] }),
    ],
  ])
    await assert.rejects(collect(replies), /rc_e2e_unverified/);
});

test('CLI requires explicit isolation and a full Docker container ID before accessing host or registry', async () => {
  for (const args of [
    [
      '--isolated-test-container',
      'prod',
      id.repository,
      'v1.0.0-rc.9',
      'b'.repeat(40),
      'sha256:' + 'c'.repeat(64),
      'amd64',
    ],
    [
      '--not-isolated',
      id.containerId,
      id.repository,
      'v1.0.0-rc.9',
      'b'.repeat(40),
      'sha256:' + 'c'.repeat(64),
      'amd64',
    ],
  ]) {
    let calls = 0;
    const forbidden = async () => {
      calls++;
      throw Error('unexpected I/O');
    };
    await assert.rejects(runRcRolloutE2e(args, forbidden, forbidden), /rc_e2e_unverified/);
    assert.equal(calls, 0);
  }
});
