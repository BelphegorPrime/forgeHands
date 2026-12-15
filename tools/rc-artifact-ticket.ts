import { execFileSync } from 'node:child_process';
import type { PipelineTags } from '../src/release/commit-tag.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import { pipelineGitTags } from './rc-git-tags.ts';
import { rolloutTicket } from './rc-release-ticket-target.ts';
import { publishRolloutTicket } from './rc-rollout-ticket.ts';

const primary = 'https://git.szb.marcel.codes';
const project = 'marcel/forgehands';
const isCommit = (sha: string) => /^[0-9a-f]{40}$/.test(sha) && /[1-9a-f]/.test(sha);
function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function runArtifactTicketFeedback(
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
  send: typeof fetch = fetch,
  tags: Pick<PipelineTags, 'observe'> = pipelineGitTags(cwd, project),
) {
  if (env.RC_TICKET_FEEDBACK !== '1' || !env.RC_FEEDBACK_ISSUE) return { status: 'disabled' } as const;
  const {
    RC_CONFIRMED_TAG: tag,
    RC_CONFIRMED_MERGE: commitSha,
    RC_WORKFLOW_SHA: workflowSha,
    RC_WORKFLOW_RUN_ID: runId,
    RC_PUBLISH_APPROVER: approver,
  } = env;
  need(
    env.FORGEJO_SERVER_URL === primary &&
      env.FORGEJO_REPOSITORY?.toLowerCase() === project &&
      env.RC_WORKFLOW_REF === 'refs/heads/master' &&
      env.RC_WORKFLOW_EVENT === 'workflow_dispatch' &&
      approver &&
      env.RC_WORKFLOW_ACTOR === approver &&
      workflowSha &&
      isCommit(workflowSha) &&
      tag &&
      /^v\d{1,9}\.\d{1,9}\.\d{1,9}-rc\.[1-9]\d{0,8}$/.test(tag) &&
      commitSha &&
      isCommit(commitSha) &&
      runId &&
      /^[1-9]\d{0,15}$/.test(runId),
    'artifact_ticket_not_authorized',
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    }).trim();
  need(
    git('rev-parse', 'HEAD') === workflowSha &&
      git('rev-parse', 'refs/remotes/origin/master') === workflowSha &&
      git('rev-list', '--first-parent', 'HEAD').split('\n').includes(commitSha),
    'artifact_release_not_on_protected_history',
  );
  const target = rolloutTicket(git, commitSha, tag);
  need(target && String(target.issue) === env.RC_FEEDBACK_ISSUE, 'artifact_ticket_not_verified');
  const observed = await tags.observe(project, tag);
  need(observed.kind === 'present' && observed.commitSha === commitSha, 'release_tag_not_verified');

  let outcome: { kind: 'artifact_timeout' } | { kind: 'deployment_proposed'; repository: string; pullRequest: number };
  if (env.RC_ARTIFACT_OUTCOME === 'image_release_alias_timeout' && !env.RC_DEPLOYMENT_RESULT) {
    outcome = { kind: 'artifact_timeout' };
  } else {
    need(
      env.RC_ARTIFACT_OUTCOME === 'recorded' &&
        env.RC_DEPLOYMENT_RESULT &&
        env.RC_DEPLOYMENT_RESULT.length <= 2048 &&
        env.RC_DEPLOYMENT_REPOSITORY,
      'artifact_ticket_outcome_unknown',
    );
    const decoded = decodeRecord(JSON.parse(env.RC_DEPLOYMENT_RESULT));
    const draft = decoded.ok ? decoded.value : null;
    need(
      draft &&
        (draft.status === 'opened' || draft.status === 'already_open') &&
        draft.branch === 'deploy/release/' + tag &&
        typeof draft.pullRequest === 'number' &&
        Number.isSafeInteger(draft.pullRequest) &&
        draft.pullRequest > 0,
      'artifact_ticket_deployment_unverified',
    );
    outcome = { kind: 'deployment_proposed', repository: env.RC_DEPLOYMENT_REPOSITORY, pullRequest: draft.pullRequest };
  }
  return {
    status: await publishRolloutTicket(
      { ...target, tag, commitSha, runId, approver, outcome },
      { approvedIssue: env.RC_FEEDBACK_ISSUE, token: env.RC_TICKET_FEEDBACK_TOKEN },
      send,
    ),
  } as const;
}

if (import.meta.main) {
  try {
    const result = await runArtifactTicketFeedback(process.env);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const reason =
      error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'artifact_feedback_unconfirmed';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
