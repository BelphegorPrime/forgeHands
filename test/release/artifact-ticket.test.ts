import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runArtifactTicketFeedback } from '../../tools/rc-artifact-ticket.ts';
import { pipelineGitTags } from '../../tools/rc-git-tags.ts';

const tag = 'v1.0.0-rc.11';
const paths = ['CHANGELOG.md', 'openapi.yaml', 'package.json', 'package-lock.json'];
const origin = 'https://git.szb.marcel.codes';

test('protected artifact feedback binds the real Git release to one open issue and never closes it', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'forgehands-artifact-feedback-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'master');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'release-test@example.test');
  for (const name of paths) writeFileSync(join(cwd, name), 'old\n');
  git('add', ...paths);
  git('commit', '-qm', 'build base');
  const base = git('rev-parse', 'HEAD');
  for (const name of paths) writeFileSync(join(cwd, name), 'new\n');
  git('commit', '-qam', 'chore: release ' + tag + '\n\nRelease intent: issue #8, comment 12; source ' + base + '.');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', head);
  git('remote', 'add', 'origin', cwd);
  git('tag', tag, head);
  const scope: NodeJS.ProcessEnv = {
    FORGEJO_SERVER_URL: origin,
    FORGEJO_REPOSITORY: 'marcel/forgeHands',
    RC_WORKFLOW_REF: 'refs/heads/master',
    RC_WORKFLOW_SHA: head,
    RC_WORKFLOW_EVENT: 'workflow_dispatch',
    RC_WORKFLOW_RUN_ID: '99',
    RC_WORKFLOW_ACTOR: 'release-operator',
    RC_PUBLISH_APPROVER: 'release-operator',
    RC_CONFIRMED_TAG: tag,
    RC_CONFIRMED_MERGE: head,
    RC_ARTIFACT_OUTCOME: 'image_release_alias_timeout',
    RC_TICKET_FEEDBACK: '1',
    RC_FEEDBACK_ISSUE: '8',
    RC_TICKET_FEEDBACK_TOKEN: 'issue-test-scope',
  };
  const notes = [{ id: 12, body: '/forgehands release', user: { id: 1, login: 'release-operator' } }];
  let truncated = false;
  let reads = 0;
  let writes = 0;
  const fetcher: typeof fetch = async (target, options) => {
    const url = new URL(String(target));
    assert.equal(url.origin, origin);
    assert.equal(new Headers(options?.headers).get('authorization'), 'token issue-test-scope');
    const { pathname } = url;
    if (options?.method === 'POST') {
      assert.equal(pathname, '/api/v1/repos/marcel/forgehands/issues/8/comments');
      notes.push({ id: 13 + writes++, body: JSON.parse(String(options.body)).body, user: { id: 5, login: 'bot' } });
      throw new Error('test: response lost after create');
    }
    assert.equal(options?.method, 'GET');
    reads++;
    if (pathname === '/api/v1/user') return Response.json({ id: 5 });
    if (pathname === '/api/v1/repos/marcel/forgehands/issues/8') return Response.json({ number: 8, state: 'open' });
    assert.equal(pathname, '/api/v1/repos/marcel/forgehands/issues/8/comments');
    return Response.json(notes, truncated ? { headers: { 'x-total-count': '51' } } : undefined);
  };
  const tags = pipelineGitTags(cwd, 'marcel/forgehands');
  const call = (overrides: NodeJS.ProcessEnv = {}) =>
    runArtifactTicketFeedback({ ...scope, ...overrides }, cwd, fetcher, tags);
  assert.deepEqual(await call({ RC_TICKET_FEEDBACK: '0' }), { status: 'disabled' });
  assert.equal(reads, 0);
  await assert.rejects(call({ RC_FEEDBACK_ISSUE: '9' }), /artifact_ticket_not_verified/);
  git('tag', '-f', tag, base);
  await assert.rejects(call(), /release_tag_not_verified/);
  git('tag', '-f', tag, head);
  await assert.rejects(call({ RC_ARTIFACT_OUTCOME: 'image_digest_mismatch' }), /artifact_ticket_outcome_unknown/);
  assert.equal(reads, 0);
  truncated = true;
  await assert.rejects(call(), /rollout_ticket_unavailable/);
  assert.equal(writes, 0);
  truncated = false;
  assert.deepEqual(await call(), { status: 'artifact_feedback_recorded' });
  await call();
  assert.equal(writes, 1);
  assert.match(notes[1].body, /60 minutes.*remains open/);
  assert.doesNotMatch(notes[1].body, /Deployment draft/);
  const deploy = {
    RC_ARTIFACT_OUTCOME: 'recorded',
    RC_DEPLOYMENT_REPOSITORY: 'marcel/infrastructure',
    RC_DEPLOYMENT_RESULT: JSON.stringify({ status: 'opened', branch: 'deploy/release/' + tag, pullRequest: 42 }),
  };
  await assert.rejects(
    call({ ...deploy, RC_DEPLOYMENT_REPOSITORY: 'evil.test/path?abc' }),
    /release_deployment_link_invalid/,
  );
  await call(deploy);
  await call({ ...deploy, RC_DEPLOYMENT_RESULT: deploy.RC_DEPLOYMENT_RESULT.replace('opened', 'already_open') });
  assert.equal(writes, 2);
  assert.match(notes[2].body, /Deployment draft: https:\/\/git\.szb\.marcel\.codes\/marcel\/infrastructure\/pulls\/42/);
  notes.push({ id: 16, body: '/forgehands release', user: { id: 1, login: 'release-operator' } });
  await assert.rejects(call(), /release_ticket_command_not_verified/);
  assert.equal(writes, 2);
});
