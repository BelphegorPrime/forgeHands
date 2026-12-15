// @ts-nocheck -- the fakes implement only the calls under test; their shapes are checked by the behaviour they drive.
import assert from 'node:assert/strict';
import test from 'node:test';
import { deploymentForgeOf, proposeDeploymentPin } from '../../src/release/deployment-proposal.ts';
import { ForgejoForge } from '../../src/forge/forgejo/index.ts';
import { infraForge, b64, text } from '../helpers/deployment-fake.ts';

const source = 'team/app';
const infra = 'team/infra';
const srcSha = 'a'.repeat(40);
const integrity = 'sha512-' + 'A'.repeat(86) + '==';
const digest = 'sha256:' + 'b'.repeat(64);
const npmSettings = {
  tagPattern: 'v{version}',
  versionFiles: ['package.json'],
  changelogPath: 'CHANGELOG.md',
  prereleaseIdentifier: 'rc',
  artifact: { kind: 'npm', package: '@team/app', registry: 'https://registry.example' },
  deployment: { repository: infra, file: 'deploy/app.env', pinPattern: 'APP_VERSION={version}' },
};
const containerSettings = {
  ...npmSettings,
  artifact: { kind: 'container', image: 'ghcr.io/team/app' },
  deployment: { repository: infra, file: 'deploy/app.yml', pinPattern: 'image: ghcr.io/team/app:{version}' },
};

function proposal(settings, overrides = {}) {
  return {
    repository: source,
    pullRequest: 7,
    version: '1.2.0',
    tag: 'v1.2.0',
    commitSha: srcSha,
    changelogPath: 'CHANGELOG.md',
    settings,
    artifact:
      settings.artifact.kind === 'npm'
        ? { kind: 'npm', package: '@team/app', version: '1.2.0', integrity }
        : { kind: 'container', image: 'ghcr.io/team/app', digest },
    forgeUrl: 'https://forge.example',
    ...overrides,
  };
}

const envBase = { path: 'deploy/app.env', content: 'APP_VERSION=1.1.0\nOTHER=keep\n' };
const yamlBase = {
  path: 'deploy/app.yml',
  content: 'services:\n  app:\n    image: ghcr.io/team/app:v1.1.0\n    user: node\n',
};

test('a deployment pull request changes only the pin line, is opened once, and is never merged', async () => {
  const { forge, state } = infraForge(envBase);
  const outcome = await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(forge));
  assert.deepEqual(outcome, { status: 'opened', repository: infra, pullRequest: 40, branch: 'deploy/release/v1.2.0' });
  const branch = state.branches.get('deploy/release/v1.2.0');
  const written = text(state.commits.get(branch).files.get('deploy/app.env'));
  assert.equal(written, 'APP_VERSION=1.2.0\nOTHER=keep\n');
  assert.deepEqual(
    written.split('\n').filter((line, index) => line !== envBase.content.split('\n')[index]),
    ['APP_VERSION=1.2.0'],
  );
  const pull = state.pulls[0];
  assert.equal(pull.title, 'feat(app): app v1.2.0');
  assert.equal(pull.base.ref, 'master');
  assert.match(pull.body, /Release pull request: https:\/\/forge\.example\/team\/app\/pulls\/7/);
  assert.match(
    pull.body,
    new RegExp('Changelog: CHANGELOG\\.md section 1\\.2\\.0 at https://forge\\.example/team/app/src/commit/' + srcSha),
  );
  assert.match(pull.body, /Not merged by ForgeHands/);
  assert.deepEqual(state.merged, []);
});

test('a container pin is the digest of the proven image, and the other lines of the file stay as they are', async () => {
  const { forge, state } = infraForge(yamlBase);
  const outcome = await proposeDeploymentPin(proposal(containerSettings), deploymentForgeOf(forge));
  assert.equal(outcome.status, 'opened');
  const written = text(state.commits.get(state.branches.get('deploy/release/v1.2.0')).files.get('deploy/app.yml'));
  assert.equal(written, yamlBase.content.replace('ghcr.io/team/app:v1.1.0', 'ghcr.io/team/app@' + digest));
  assert.equal(state.pulls[0].title, 'feat(app): app v1.2.0');
});

test('a lost branch answer is read back, the pull request follows, and the write is not sent again', async () => {
  const { forge, state } = infraForge(envBase, { loseBranchAnswer: true });
  const outcome = await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(forge));
  assert.equal(outcome.status, 'opened');
  assert.equal(state.writes.filter(([name]) => name === 'writeFile').length, 1);
});

test('a lost pull request answer is read back and adopted, not opened a second time', async () => {
  const { forge, state } = infraForge(envBase, { loseCreatePullAnswer: true });
  const outcome = await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(forge));
  assert.equal(outcome.status, 'opened');
  assert.equal(state.pulls.length, 1);
});

test('a second run finds the pull request it opened and writes nothing', async () => {
  const { forge, state } = infraForge(envBase);
  const first = await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(forge));
  const writes = state.writes.length;
  const second = await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(forge));
  assert.equal(first.status, 'opened');
  assert.deepEqual(second, {
    status: 'already_open',
    repository: infra,
    pullRequest: first.pullRequest,
    branch: first.branch,
  });
  assert.equal(state.writes.length, writes);
});

test('a pin line that matches twice, a downgrade, and a branch that holds another change all block without a write', async () => {
  const ambiguous = infraForge({ path: 'deploy/app.env', content: 'APP_VERSION=1.1.0\nAPP_VERSION=1.1.0\n' });
  assert.deepEqual(await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(ambiguous.forge)), {
    status: 'blocked',
    reason: 'deployment_pin_missing_or_ambiguous',
  });
  assert.deepEqual(ambiguous.state.writes, []);

  const newer = infraForge({ path: 'deploy/app.env', content: 'APP_VERSION=1.3.0\n' });
  assert.deepEqual(await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(newer.forge)), {
    status: 'blocked',
    reason: 'deployment_downgrade',
  });
  assert.deepEqual(newer.state.writes, []);

  const other = infraForge(envBase, { branches: { 'deploy/release/v1.2.0': 'APP_VERSION=9.9.9\n' } });
  assert.deepEqual(await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(other.forge)), {
    status: 'blocked',
    reason: 'deployment_branch_conflict',
  });
  assert.deepEqual(other.state.writes, []);
});

test('a deployment already at the release is not proposed, and a closed pull request is handed over, never reopened', async () => {
  const current = infraForge({ path: 'deploy/app.env', content: 'APP_VERSION=1.2.0\n' });
  assert.deepEqual(await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(current.forge)), {
    status: 'already_pinned',
  });
  assert.deepEqual(current.state.writes, []);

  const closed = infraForge(envBase, {
    branches: { 'deploy/release/v1.2.0': 'APP_VERSION=1.2.0\nOTHER=keep\n' },
    pulls: [
      {
        number: 12,
        state: 'closed',
        title: 'feat(app): app v1.2.0',
        body: '',
        head: { ref: 'deploy/release/v1.2.0' },
        base: { ref: 'master' },
      },
    ],
  });
  assert.deepEqual(await proposeDeploymentPin(proposal(npmSettings), deploymentForgeOf(closed.forge)), {
    status: 'blocked',
    reason: 'deployment_pull_closed',
  });
  assert.deepEqual(closed.state.writes, []);
});

test('a deployment repository that is the release repository is refused before anything is read', async () => {
  const { forge } = infraForge(envBase);
  const same = { ...npmSettings, deployment: { ...npmSettings.deployment, repository: source } };
  assert.deepEqual(await proposeDeploymentPin(proposal(same), deploymentForgeOf(forge)), {
    status: 'blocked',
    reason: 'deployment_is_source',
  });
});

test('a contents write that names a new branch asks Forgejo to create it from the base in the same request', async () => {
  const bodies = [];
  const forge = new ForgejoForge(async (_repo, method, _path, body) => {
    bodies.push({ method, body });
    return { commit: { sha: 'd'.repeat(40) } };
  });
  const change = { message: 'feat(app): app v1.2.0', branch: 'master', content: b64('x'), sha: 'blob' };
  assert.equal(
    await forge.writeFile(infra, 'deploy/app.env', { ...change, newBranch: 'deploy/release/v1.2.0' }),
    'd'.repeat(40),
  );
  await forge.writeFile(infra, 'deploy/app.env', change);
  assert.deepEqual(bodies[0], {
    method: 'PUT',
    body: {
      content: change.content,
      message: change.message,
      branch: 'master',
      sha: 'blob',
      new_branch: 'deploy/release/v1.2.0',
    },
  });
  assert.equal(bodies[1].body.new_branch, undefined);
});
