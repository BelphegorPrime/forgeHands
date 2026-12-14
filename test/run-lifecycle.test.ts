import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunLifecycle } from '../src/agent/run-lifecycle.ts';
import { RELEASE_PLAN_AGENT_LABEL } from '../src/release/plan-agent.ts';
import type { Job } from '../src/types.ts';

function job(label: string): Job {
  return {
    id: 'j1',
    key: 'owner/repo#1:' + label,
    label,
    event: { type: 'issues.labeled' },
    status: 'running',
  } as unknown as Job;
}

test('the run observer sends a release plan agent to its own poll and every other run to the watcher', async () => {
  const seen: string[] = [];
  const lifecycle = new RunLifecycle(
    {
      poll: async (j: Job, now: number) => {
        seen.push('watcher:' + j.label + ':' + now);
        return true;
      },
      escalateFailure: async () => false,
      failed: async () => false,
    },
    async (j: Job, now: number) => {
      seen.push('plan:' + j.label + ':' + now);
      return false;
    },
    {} as never,
  );
  assert.equal(await lifecycle.observe(job('ai:ready'), 5), true);
  assert.equal(await lifecycle.observe(job(RELEASE_PLAN_AGENT_LABEL), 6), false);
  assert.deepEqual(seen, ['watcher:ai:ready:5', 'plan:' + RELEASE_PLAN_AGENT_LABEL + ':6']);
});
