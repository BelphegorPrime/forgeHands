import { execFileSync } from 'node:child_process';
import { checkReleaseMerge } from './rc-merge-check.ts';
import { rolloutTicket } from './rc-release-ticket-target.ts';
import { publishRolloutTicket } from './rc-rollout-ticket.ts';

const waitingReasons = new Set([
  'forgejo_merge_ci_not_green',
  'image_merge_ci_not_green',
  'ambiguous_image_ci',
  'evidence_service_unavailable',
  'incomplete_image_checks',
  'merge_ci_not_green',
]);

export async function runMergeCiFeedback(env: NodeJS.ProcessEnv, cwd = process.cwd(), send: typeof fetch = fetch) {
  if (env.RC_MERGE_CI_FEEDBACK !== '1') return { status: 'disabled' } as const;
  const {
    RC_WORKFLOW_EVENT: event,
    RC_WORKFLOW_RUN_ID: runId,
    RC_MERGE_CI_REQUESTER: approver,
    RC_MERGE_CI_PR: pullRequest,
    RC_MERGE_CI_SHA: commitSha,
    RC_MERGE_CI_WAIT_REASON: waitReason,
  } = env;
  if (
    event !== 'pull_request' ||
    !runId ||
    !/^[1-9][0-9]{0,15}$/.test(runId) ||
    !approver ||
    !/^[a-z0-9_][a-z0-9_.-]{0,62}$/i.test(approver) ||
    !pullRequest ||
    !/^[1-9][0-9]{0,8}$/.test(pullRequest) ||
    !commitSha ||
    !/^[a-f0-9]{40}$/.test(commitSha) ||
    !waitReason ||
    !waitingReasons.has(waitReason)
  )
    throw new Error('merge_ci_feedback_not_authorized');

  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    }).trim();
  const version = JSON.parse(git('show', commitSha + ':package.json'))?.version;
  const tag = 'v' + String(version);
  if (!/^v\d{1,9}\.\d{1,9}\.\d{1,9}-rc\.[1-9]\d{0,8}$/.test(tag)) return { status: 'not_candidate' } as const;
  const target = rolloutTicket(git, commitSha, tag);
  if (!target) throw new Error('merge_ci_release_ticket_unverified');

  // Do not mistake failure to authenticate the PR/commit for failure of its CI.
  // This flag is only set after the verifier has independently bound the release to the PR and protected history.
  let verifiedIdentity = false;
  let reason: string | undefined;
  try {
    const result = await checkReleaseMerge([pullRequest, commitSha], {
      cwd,
      env,
      send,
      onVerifiedIdentity: () => {
        verifiedIdentity = true;
      },
    });
    if (result.status === 'blocked') reason = result.reason;
  } catch (error) {
    if (error instanceof Error) reason = error.message;
  }
  if (!verifiedIdentity || !reason || !waitingReasons.has(reason)) return { status: 'not_reportable' } as const;

  return {
    status: await publishRolloutTicket(
      {
        ...target,
        tag,
        commitSha,
        runId,
        approver,
        outcome: { kind: 'merge_ci_blocked', pullRequest: Number(pullRequest) },
      },
      { approvedIssue: String(target.issue), token: env.RC_MERGE_CI_FEEDBACK_TOKEN },
      send,
    ),
  } as const;
}

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(await runMergeCiFeedback(process.env)) + '\n');
  } catch {
    process.stdout.write('{"status":"blocked","reason":"merge_ci_feedback_unconfirmed"}\n');
    process.exitCode = 1;
  }
}
