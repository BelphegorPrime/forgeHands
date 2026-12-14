import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { hotfixStageWorkflow } from '../src/release/hotfix/stage-workflows.ts';
import { initPullRequestFiles } from '../src/release/init/change.ts';
import { findMissingRequirements, initRequirements } from '../src/release/init/requirements.ts';
import { loadInitTemplate } from '../src/release/init/template.ts';

const stageTemplate = 'hotfix-stage-anchor.yaml';

test('init detection lists a release repository that lacks the stage workflow, the stage workflow first', async () => {
  const checked: string[] = [];
  const forge = {
    fileExists: async (repository: string, path: string) => {
      checked.push(repository + ' ' + path);
      return repository !== 'owner/without';
    },
  };
  const missing = await findMissingRequirements(['owner/with', 'owner/without'], forge);
  assert.deepEqual(missing, [{ repository: 'owner/without', missing: [hotfixStageWorkflow] }]);
  assert.equal(initRequirements[0]?.path, hotfixStageWorkflow);
  assert.deepEqual(checked, ['owner/with ' + hotfixStageWorkflow, 'owner/without ' + hotfixStageWorkflow]);
});

test('init detection opens no request for a release repository that has the stage workflow', async () => {
  const missing = await findMissingRequirements(['owner/a', 'owner/b'], { fileExists: async () => true });
  assert.deepEqual(missing, []);
});

test('init detection reports one entry per repository, however often it is listed', async () => {
  const missing = await findMissingRequirements(['owner/a', 'owner/a'], { fileExists: async () => false });
  assert.deepEqual(missing, [{ repository: 'owner/a', missing: [hotfixStageWorkflow] }]);
});

test('a second init detection does not ask again for a repository that already has an init ticket', async () => {
  let reads = 0;
  const forge = {
    fileExists: async () => {
      reads++;
      return false;
    },
  };
  const first = await findMissingRequirements(['owner/a'], forge);
  assert.equal(first.length, 1);
  const alreadyTicketed = new Set(first.map((entry) => entry.repository));
  const second = await findMissingRequirements(['owner/a'], forge, { alreadyTicketed });
  assert.deepEqual(second, []);
  assert.equal(reads, 1);
});

test('init detection refuses a forge that cannot check for files instead of reporting the repository complete', async () => {
  await assert.rejects(findMissingRequirements(['owner/a'], {}), /needs a forge that can check for files/);
});

test('the init template is read from ForgeHands package files and only from its template directory', async () => {
  const read: string[] = [];
  const text = await loadInitTemplate(stageTemplate, async (url) => {
    read.push(url.href);
    return 'name: stub\n';
  });
  assert.equal(text, 'name: stub\n');
  assert.equal(read.length, 1);
  assert.match(read[0] ?? '', /\/src\/release\/init\/templates\/hotfix-stage-anchor\.yaml$/);
  await assert.rejects(loadInitTemplate('../../package.yaml'), /unknown init template/);
});

test('the init template is the stage workflow ForgeHands runs itself, so the copy does not drift silently', async () => {
  const own = await readFile(new URL('../.forgejo/workflows/hotfix-stage-anchor.yaml', import.meta.url), 'utf8');
  assert.equal(await loadInitTemplate(stageTemplate), own);
});

test('the init pull request contains exactly the stage workflow file, with the template content', () => {
  const templates = new Map([[stageTemplate, 'name: stage\n']]);
  const files = initPullRequestFiles(
    initRequirements.filter((requirement) => requirement.path === hotfixStageWorkflow),
    templates,
  );
  assert.deepEqual(files, [{ path: hotfixStageWorkflow, content: 'name: stage\n' }]);
});

test('the init pull request has no file when nothing is missing', () => {
  assert.deepEqual(initPullRequestFiles([], new Map()), []);
});

test('building the init pull request refuses a requirement without a template', () => {
  assert.throws(() => initPullRequestFiles(initRequirements, new Map()), /no init template for \.forgejo/);
});
