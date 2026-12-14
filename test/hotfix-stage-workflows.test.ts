import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hotfixStageWorkflow, requireHotfixStageWorkflows } from '../src/release/hotfix/stage-workflows.ts';

test('staging refuses to start when a release repository lacks the stage workflow', async () => {
  const checked: string[] = [];
  const forge = {
    fileExists: async (repository: string, path: string) => {
      checked.push(repository + ' ' + path);
      return repository !== 'owner/without';
    },
  };
  await assert.rejects(
    requireHotfixStageWorkflows(['owner/with', 'owner/without'], forge),
    /hotfix staging needs \.forgejo\/workflows\/hotfix-stage-anchor\.yaml in owner\/without/,
  );
  assert.deepEqual(checked, ['owner/with ' + hotfixStageWorkflow, 'owner/without ' + hotfixStageWorkflow]);
});

test('staging starts when every release repository carries the stage workflow', async () => {
  await requireHotfixStageWorkflows(['owner/a', 'owner/b'], { fileExists: async () => true });
});

test('staging refuses to start on a forge that cannot check for the workflow', async () => {
  await assert.rejects(requireHotfixStageWorkflows(['owner/a'], {}), /needs a forge that can check/);
});
