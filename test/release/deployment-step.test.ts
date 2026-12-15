import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { runDeploymentStep } from '../../tools/rc-propose-deployment.ts';

const receipt = {
  status: 'recorded',
  release: 42,
  tag: 'v1.0.0-rc.10',
  commitSha: 'b'.repeat(40),
  image: 'ghcr.io/belphegorprime/forgehands',
  digest: 'sha256:' + 'd'.repeat(64),
} as const;
const env = {
  FORGEJO_SERVER_URL: 'https://git.szb.marcel.codes',
  FORGEJO_REPOSITORY: 'marcel/forgeHands',
  RC_WORKFLOW_REF: 'refs/heads/master',
  RC_PUBLISH_APPROVER: 'owner',
  RC_WORKFLOW_ACTOR: 'owner',
  RC_DEPLOYMENT_DRAFT: '1',
  RC_DEPLOYMENT_REPOSITORY: 'owner/infra',
  RC_DEPLOYMENT_BASE: 'main',
  RC_DEPLOYMENT_FILE: 'compose.yaml',
  RC_DEPLOYMENT_PREVIOUS_PIN: receipt.image + ':1.0.0-rc.9',
  RC_DEPLOYMENT_TOKEN: 'fixture-only',
  RC_VERIFIED_RELEASE_RECEIPT: JSON.stringify(receipt),
  RC_CONFIRMED_TAG: receipt.tag,
  RC_CONFIRMED_MERGE: receipt.commitSha,
};

const source = 'c'.repeat(40);
const git = (...args: string[]) => {
  if (args[0] === 'rev-list') return receipt.commitSha + ' ' + source;
  if (args[0] === 'diff') return ['CHANGELOG.md', 'openapi.yaml', 'package-lock.json', 'package.json'].join('\0');
  if (args[1]?.endsWith(':CHANGELOG.md')) return '# Changelog\n\n## 1.0.0-rc.10';
  assert.equal(args[0], 'show');
  return 'chore: release ' + receipt.tag + '\n\nRelease intent: issue #8, comment 12; source ' + source + '.';
};

test('deployment step consumes only the verified receipt for this authorized confirmation', async () => {
  const never = async () => assert.fail('must not start the deployment writer');
  assert.deepEqual(await runDeploymentStep({ ...env, RC_DEPLOYMENT_DRAFT: '' }, never), { status: 'disabled' });
  for (const changed of [
    { RC_WORKFLOW_ACTOR: 'bot' },
    { RC_WORKFLOW_REF: 'refs/heads/another-branch' },
    { RC_CONFIRMED_TAG: 'v1.0.0' },
    { RC_CONFIRMED_MERGE: 'c'.repeat(40) },
    { RC_VERIFIED_RELEASE_RECEIPT: '{' },
    { RC_VERIFIED_RELEASE_RECEIPT: JSON.stringify({ ...receipt, digest: 'latest' }) },
  ])
    assert.equal((await runDeploymentStep({ ...env, ...changed }, never)).status, 'blocked');

  const result = await runDeploymentStep(
    env,
    async (observed, policy, token) => {
      assert.deepEqual(observed, { ...receipt, source: { issue: 8, changelogLine: 3 } });
      assert.deepEqual(policy, {
        enabled: true,
        repository: 'owner/infra',
        sourceRepository: 'marcel/forgehands',
        sourceUrl: 'https://git.szb.marcel.codes/marcel/forgeHands',
        base: 'main',
        path: 'compose.yaml',
        image: receipt.image,
        previousPin: env.RC_DEPLOYMENT_PREVIOUS_PIN,
      });
      assert.equal(token, 'fixture-only');
      return { status: 'opened', pullRequest: 1, branch: 'deploy/release/' + receipt.tag };
    },
    git,
  );
  assert.equal(result.status, 'opened');
});

test('the writer is not called without the exact changelog and immutable request', async () => {
  const never = async () => assert.fail('must not start the deployment writer');
  for (const mismatch of ['headings', 'intent']) {
    const altered = (...args: string[]) =>
      mismatch === 'headings' && args[1]?.endsWith(':CHANGELOG.md')
        ? '## 1.0.0-rc.100'
        : mismatch === 'intent' && args[1] === '-s'
          ? 'chore: release ' + receipt.tag
          : git(...args);
    assert.deepEqual(await runDeploymentStep(env, never, altered), {
      status: 'blocked',
      reason: 'deployment_release_source_not_verified',
    });
  }
});

test('release workflow places the optional deployment draft after the verified receipt', () => {
  const workflow = parse(readFileSync(new URL('../../.forgejo/workflows/rc-publish.yaml', import.meta.url), 'utf8'));
  const steps = workflow.jobs.tag.steps as Array<{
    id?: string;
    run: string;
    if?: string;
    env: Record<string, string>;
  }>;
  const record = steps.findIndex((step) => step.id === 'record');
  const deployment = steps.findIndex((step) => step.run.includes('tools/rc-propose-deployment.ts'));
  assert.ok(record >= 0 && deployment === record + 1);
  assert.match(steps[record].run, /GITHUB_OUTPUT/);
  assert.equal(steps[deployment].if, "vars.FORGEHANDS_RC_DEPLOYMENT_DRAFT == '1'");
  assert.equal(steps[deployment].env.RC_VERIFIED_RELEASE_RECEIPT, '${{ steps.record.outputs.receipt }}');
  assert.ok(!('RC_DEPLOYMENT_TOKEN' in steps[record].env));
});
