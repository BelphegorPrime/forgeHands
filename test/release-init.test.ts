import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hotfixStageWorkflow } from '../src/release/hotfix/stage-workflows.ts';
import { initPullRequestFiles } from '../src/release/init/change.ts';
import { findMissingRequirements, initRequirements } from '../src/release/init/requirements.ts';
import { loadInitTemplate, renderInitTemplate, verifierPinMarker } from '../src/release/init/template.ts';
import { verifierPin } from '../src/release/init/verifier-pin.ts';

const stageTemplate = 'hotfix-stage-anchor.yaml';
const pin = 'a'.repeat(40);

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

test('the init template is generic: no repository literal and no forge host, the origin comes from the receipt', async () => {
  const text = await loadInitTemplate(stageTemplate);
  assert.doesNotMatch(text, /marcel\/forgehands/i);
  assert.doesNotMatch(text, /szb\.marcel\.codes/);
  // The only https host the template names is the public verifier mirror.
  assert.deepEqual([...new Set(text.match(/https:\/\/[a-z][a-z0-9.-]*\.[a-z]+/g))], ['https://github.com']);
  assert.match(
    text,
    /if: github\.ref == 'refs\/heads\/master' && vars\.FORGEHANDS_HOTFIX_STAGE_ANCHOR == '1' && github\.actor == vars\.FORGEHANDS_HOTFIX_STAGE_SERVICE/,
  );
  assert.match(text, /node \/tmp\/forgehands-verifier\/tools\/hotfix\/anchor-stage\.ts/);
});

test('the init template fetches the verifier anonymously from the public mirror at one pinned commit', async () => {
  const text = await loadInitTemplate(stageTemplate);
  const step = text.slice(
    text.indexOf('- name: Fetch the pinned verifier'),
    text.indexOf('- name: Verify stable base'),
  );
  assert.match(step, /https:\/\/github\.com\/BelphegorPrime\/forgeHands\.git/);
  assert.match(step, /fetch -q --depth 1 --no-tags/);
  assert.match(step, /test "\$\(git -C "\$verifier" rev-parse HEAD\)" = "\$VERIFIER_PIN"/);
  assert.doesNotMatch(step, /token|github\.token|Authorization|extraHeader|GIT_CONFIG|secrets\./i);
  assert.equal(text.split(verifierPinMarker).length - 1, 1);
  assert.match(step, /VERIFIER_PIN: __VERIFIER_PIN__/);
});

test('the generic init template keeps the stage run checks of the ForgeHands workflow', async () => {
  const text = await loadInitTemplate(stageTemplate);
  assert.match(text, /\[\[ "\$STAGE_RUN_ID" =~ \^\[1-9\]\[0-9\]\{0,15\}\$ \]\]/);
  assert.match(text, /Hotfix staging run ID: %s/);
});

test('rendering the init template substitutes a full commit id for the verifier pin marker', () => {
  const rendered = renderInitTemplate('uses ' + verifierPinMarker + ' and ' + verifierPinMarker + '\n', pin);
  assert.equal(rendered, 'uses ' + pin + ' and ' + pin + '\n');
});

test('rendering the init template refuses the PENDING pin so no workflow with an unset verifier is opened', () => {
  assert.equal(verifierPin, 'PENDING');
  assert.throws(() => renderInitTemplate('x ' + verifierPinMarker, verifierPin), /verifier pin is not set/);
  assert.throws(() => renderInitTemplate('x', 'a'.repeat(39)), /verifier pin is not set/);
  assert.throws(() => renderInitTemplate('x', 'A'.repeat(40)), /verifier pin is not set/);
});

test('the init pull request refuses to build while the verifier pin is PENDING', async () => {
  const templates = new Map([[stageTemplate, await loadInitTemplate(stageTemplate)]]);
  assert.throws(() => initPullRequestFiles(initRequirements, templates), /verifier pin is not set/);
});

test('the init pull request contains exactly the stage workflow file, with the template content', () => {
  const templates = new Map([[stageTemplate, 'name: stage\n']]);
  const files = initPullRequestFiles(
    initRequirements.filter((requirement) => requirement.path === hotfixStageWorkflow),
    templates,
    pin,
  );
  assert.deepEqual(files, [{ path: hotfixStageWorkflow, content: 'name: stage\n' }]);
});

test('the init pull request has no file when nothing is missing', () => {
  assert.deepEqual(initPullRequestFiles([], new Map()), []);
});

test('building the init pull request refuses a requirement without a template', () => {
  assert.throws(() => initPullRequestFiles(initRequirements, new Map()), /no init template for \.forgejo/);
});
