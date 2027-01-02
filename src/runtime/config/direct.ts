import { MAX_CONTROL_CONCURRENT, MAX_CONTROL_RUNS_PER_HOUR } from '../../agent/control-limits.ts';
import { assertRiskStartup } from '../../agent/risk-config.ts';
import { parseNotify } from '../../notify/config.ts';
import { readLegacySchedulerOptions } from '../../release/legacy-scheduler.ts';
import { RELEASE_PLAN_AGENT_LABEL } from '../../release/plan-agent.ts';
import { parseCron } from '../../schedule/cron.ts';
import type { BaseConfig, DirectConfig, ReviewerFamilyPolicy } from '../../types.ts';
import { assertControlTokenApart, parseDecisionInbox } from './decision.ts';
import { epicGapMaxTicketsOf } from './epics.ts';
import { parseBotRepos, parseHumanLogin, parseLogins } from './identity.ts';
import { parseMergePolicy } from './merge-policy.ts';
import {
  archiveDays,
  checksFromCiOf,
  cleanupDirOf,
  commentRestartsOf,
  deleteDays,
  diskFreeGbOf,
  diskPercentOf,
  failureEscalateOf,
  hoursOf,
  nudgeMessageOf,
  nudgePercentOf,
  nudgeTimeoutOf,
  operatorLabelOf,
  parseRunHistory,
  providerBlocksOf,
  remindDays,
  revertRateAlertOf,
  reviewSwitch,
  ticketPreflightBlockOf,
  ticketPreflightOf,
} from './operations.ts';
import { httpUrl, positiveInt, switchDefault, switchOff, wholeOf } from './primitives.ts';
import { parseReleaseSuggestion } from './release-suggestion.ts';
import { parseRepoWeights, parseRoutes } from './routes.ts';
import { parseTracing } from './tracing.ts';

type CommonConfig = BaseConfig;
type StartupContext = Pick<
  DirectConfig,
  'humanLogin' | 'epicCloseHoldRepos' | 'epicManagedRepos' | 'epicReviewers' | 'epicReviewerMetadataToken'
> & {
  forgeUrl: string | undefined;
  forgeToken: string | undefined;
};

// LEDGER_SYNC_HOURS is the hour step of the ledger sync's cron schedule: 0 */N * * * for 1 to 23, and 0 switches the sync off.
// Default 6 gives 0 */6 * * *. A value outside that range is refused, because the hour field of cron has no step beyond 23.
export function parseLedgerSync(env: NodeJS.ProcessEnv): {
  ledgerSyncHours: number;
  ledgerSyncSchedule: string | null;
} {
  const raw = (env.LEDGER_SYNC_HOURS ?? '').trim();
  const hours = raw === '' ? 6 : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(hours) || hours > 23)
    throw new Error('LEDGER_SYNC_HOURS must be a whole number from 0 to 23 (the hour step of 0 */N * * *)');
  return { ledgerSyncHours: hours, ledgerSyncSchedule: hours === 0 ? null : parseSchedule(`0 */${hours} * * *`) };
}

function parseSchedule(expression: string): string {
  parseCron(expression);
  return expression;
}

// REVIEWER_FAMILY_POLICY: an unset or empty value is off; anything else must be one of the three names.
function parseReviewerFamilyPolicy(raw: string | undefined): ReviewerFamilyPolicy {
  const value = (raw ?? '').trim().toLowerCase();
  switch (value) {
    case '':
    case 'off':
      return 'off';
    case 'preferred':
      return 'preferred';
    case 'required':
      return 'required';
    default:
      throw new Error('REVIEWER_FAMILY_POLICY must be off, preferred or required');
  }
}

export function parseDirectConfig(
  env: NodeJS.ProcessEnv,
  secretEnv: NodeJS.ProcessEnv,
  common: CommonConfig,
  context: StartupContext,
): DirectConfig {
  const {
    forgeUrl,
    forgeToken,
    humanLogin,
    epicCloseHoldRepos,
    epicManagedRepos,
    epicReviewers,
    epicReviewerMetadataToken,
  } = context;
  const { hotfixStageRoute, releasePlanProfile, releaseAllowedSenders, allowedRepos, dataFile } = common;
  // Direct mode: start an OpenHands conversation with the agent profile that belongs to the label.
  if (!env.OPENHANDS_API_KEY) throw new Error('OPENHANDS_API_KEY is required with OPENHANDS_API_URL');
  // AGENT_SECRETS: names of environment variables whose values every started conversation receives as secrets
  // (OpenHands exposes saved secrets only to callers that pass them in the start request).
  const agentSecrets: Record<string, string> = {};
  for (const name of (env.AGENT_SECRETS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error('Invalid AGENT_SECRETS name: ' + name);
    // The agent's prompt names FORGEJO_URL and FORGEJO_TOKEN, so the neutral names reach it under those.
    const value =
      name === 'FORGE_URL' || name === 'FORGEJO_URL'
        ? forgeUrl
        : name === 'FORGE_TOKEN' || name === 'FORGEJO_TOKEN'
          ? forgeToken
          : secretEnv[name];
    if (!value) throw new Error('AGENT_SECRETS names ' + name + ', but it is not set');
    agentSecrets[name.replace(/^FORGE_/, 'FORGEJO_')] = value;
  }
  const routes = parseRoutes(env.LABEL_ROUTES || '');
  if (hotfixStageRoute && routes.get(hotfixStageRoute)?.kind !== 'issue')
    throw new Error('FORGEJO_HOTFIX_STAGE_ROUTE must be an issue worker route');
  if ([...routes.keys()].some((label) => label.toLowerCase() === RELEASE_PLAN_AGENT_LABEL))
    throw new Error('The themed release-plan agent label is reserved for signed requests');
  if (releasePlanProfile) {
    if ([...routes.values()].some((route) => route.profile.toLowerCase() === releasePlanProfile.toLowerCase()))
      throw new Error('FORGEJO_RELEASE_PLAN_PROFILE must not share a normal worker or reviewer profile');
    routes.set(RELEASE_PLAN_AGENT_LABEL, {
      profile: releasePlanProfile,
      tier: 'default',
      maxIterations: 8,
      maxBudget: null,
      maxConcurrent: 1,
      kind: 'release_plan',
      escalateTo: null,
      fallbackTo: null,
      forgejoTokenSecret: null,
    });
  }

  // A release route needs authorized senders, release settings and a forge transport; each check names that route kind.
  if ([...routes.values()].some((route) => route.kind === 'release')) {
    if (!releaseAllowedSenders.size)
      throw new Error('a release route needs at least one authorized sender (HUMAN_LOGIN or RELEASE_ALLOWED_SENDERS)');
    if (!common.releaseRepos.size) throw new Error('a release route needs RELEASE_REPOS with at least one repository');
    if (!(forgeUrl && forgeToken))
      throw new Error('a release route needs a forge transport (FORGE_URL and FORGE_TOKEN)');
  }
  // VERDICT_SOURCE: `comment` (default) is a "Verdict: OK" comment plus the approval label; `review` is Forgejo's own pull request review
  // (Approve / Request changes) on the head commit, which branch protection can enforce; `both` accepts either.
  const verdictSource = (env.VERDICT_SOURCE || 'comment').trim().toLowerCase();
  if (!['comment', 'review', 'both'].includes(verdictSource))
    throw new Error('VERDICT_SOURCE must be comment, review or both');
  if (verdictSource !== 'comment' && !(forgeUrl && forgeToken))
    throw new Error(
      'VERDICT_SOURCE=' +
        verdictSource +
        ' needs FORGEJO_URL and FORGEJO_TOKEN (or FORGE_URL and FORGE_TOKEN) to read the reviews',
    );
  // REVIEWER_FAMILY_POLICY: off (default) ignores the model family; preferred reports an unknown or shared family; required holds the run on it.
  const reviewerFamilyPolicy = parseReviewerFamilyPolicy(env.REVIEWER_FAMILY_POLICY);
  const requiredApprovals = positiveInt(env.REQUIRED_APPROVALS, 1, 'REQUIRED_APPROVALS', 20) as number;
  if (requiredApprovals > 1 && verdictSource === 'comment')
    throw new Error(
      'REQUIRED_APPROVALS above 1 needs VERDICT_SOURCE=review or both (a comment verdict has no approver to count)',
    );
  // A route's own Forgejo token: it has to be one of AGENT_SECRETS (so that it is read from the environment like the others) and is then
  // withheld from every other conversation. It must be another user than the one of FORGEJO_TOKEN, who authors the pull requests and cannot approve them.
  for (const [label, route] of routes) {
    const name = route.forgejoTokenSecret;
    if (name === null) {
      if (verdictSource === 'review' && route.kind === 'ci_success')
        throw new Error(
          'LABEL_ROUTES entry ' +
            label +
            ': VERDICT_SOURCE=review needs "forgejo_token_secret" on every review route (on: ci_success), the reviewer needs a Forgejo user of its own',
        );
      continue;
    }
    if (route.kind !== 'ci_success' && route.kind !== 'sensitive_review')
      throw new Error(
        'LABEL_ROUTES entry ' +
          label +
          ': forgejo_token_secret only applies to a review route (on: ci_success) or a security review route (on: sensitive_review)',
      );
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || !(name in agentSecrets) || ['FORGEJO_TOKEN', 'FORGEJO_URL'].includes(name)) {
      throw new Error(
        'LABEL_ROUTES entry ' +
          label +
          ': forgejo_token_secret must name an extra entry of AGENT_SECRETS (not FORGE_TOKEN or FORGE_URL)',
      );
    }
    if (agentSecrets[name] === forgeToken)
      throw new Error(
        'LABEL_ROUTES entry ' +
          label +
          ': ' +
          name +
          ' is the token of FORGE_TOKEN; the reviewer needs its own Forgejo user, the author of a pull request cannot approve it',
      );
  }
  // Two keys name who may write the second key: a security route needs a token of its own for that, or the worker could sign as the security reviewer.
  if ([...parseMergePolicy(env.MERGE_POLICY).values()].some((rule) => rule.twoKeys.length)) {
    for (const [label, route] of routes)
      if (route.kind === 'sensitive_review' && !route.forgejoTokenSecret)
        throw new Error(
          'LABEL_ROUTES entry ' +
            label +
            ': MERGE_POLICY two_keys needs "forgejo_token_secret" on every sensitive_review route, so that the worker cannot sign as the security reviewer',
        );
  }
  const maxRounds = positiveInt(env.MAX_ROUNDS, 3, 'MAX_ROUNDS', 100) as number;
  if ((positiveInt(env.ESCALATE_FROM_ROUND, maxRounds, 'ESCALATE_FROM_ROUND', 100) as number) > maxRounds)
    throw new Error('ESCALATE_FROM_ROUND must not be larger than MAX_ROUNDS');
  const mergePolicy = parseMergePolicy(env.MERGE_POLICY);
  const runHistory = parseRunHistory(env);
  const deleteAfterDays = deleteDays(env.DELETE_AFTER_DAYS, 'DELETE_AFTER_DAYS');
  const deleteFailedDays = deleteDays(env.DELETE_FAILED_AFTER_DAYS, 'DELETE_FAILED_AFTER_DAYS');
  if (deleteAfterDays && deleteFailedDays && deleteFailedDays < deleteAfterDays)
    throw new Error('DELETE_FAILED_AFTER_DAYS must not be lower than DELETE_AFTER_DAYS');
  const mergeMethod = env.MERGE_METHOD || 'merge';
  if (!['merge', 'squash', 'rebase', 'rebase-merge', 'fast-forward-only'].includes(mergeMethod))
    throw new Error('MERGE_METHOD must be merge, squash, rebase, rebase-merge or fast-forward-only');
  if (mergePolicy.size && !(forgeUrl && forgeToken))
    throw new Error('MERGE_POLICY needs FORGEJO_URL and FORGEJO_TOKEN (or FORGE_URL and FORGE_TOKEN)');
  if ([...mergePolicy.values()].some((rule) => rule.twoKeys.length) && !parseLogins(env.SECURITY_REVIEWERS))
    throw new Error(
      'MERGE_POLICY two_keys needs SECURITY_REVIEWERS: the logins whose security review comment counts as the second key (a user the worker does not control)',
    );
  assertRiskStartup(mergePolicy, { securityReviewers: parseLogins(env.SECURITY_REVIEWERS), routes });
  if (remindDays(env.REMIND_AFTER_DAYS) && !(forgeUrl && forgeToken && parseHumanLogin(env.HUMAN_LOGIN)))
    throw new Error(
      'REMIND_AFTER_DAYS needs FORGEJO_URL, FORGEJO_TOKEN and HUMAN_LOGIN (or FORGE_URL and FORGE_TOKEN)',
    );
  const decisionInbox = parseDecisionInbox(env, (env.FORGE || 'forgejo').trim().toLowerCase(), humanLogin);
  if (decisionInbox) assertControlTokenApart(env, secretEnv);
  return {
    ...common,
    tracing: parseTracing(env),
    apiUrl: httpUrl(env.OPENHANDS_API_URL!, 'OPENHANDS_API_URL').toString().replace(/\/$/, ''),
    apiKey: env.OPENHANDS_API_KEY,
    legacyReleasePreparation: readLegacySchedulerOptions(env, secretEnv, common, {
      url: env.OPENHANDS_API_URL!,
      key: env.OPENHANDS_API_KEY,
      forgeUrl,
      forgeKey: forgeToken,
      forwarded: agentSecrets,
    }),
    routes,
    releaseSuggestion: parseReleaseSuggestion(env, routes),
    providerBlocks: providerBlocksOf(env),
    attemptPublicModels: new Set(
      (env.ATTEMPT_PUBLIC_MODELS ?? '')
        .split(',')
        .map((model) => model.trim())
        .filter(Boolean),
    ),
    mergePolicy,
    mergeMethod,
    // The label that asks for another round: the first route on pull requests (the reviewer sets it, a human may too).
    changesLabel: [...routes].find(([, route]) => route.kind === 'pull_request')?.[0] || 'ai:changes',
    agentSecrets,
    workspaceDir: env.WORKSPACE_DIR || '/projects',
    // The cleanup of the workspace (README: Cleaning the workspace). Off unless WORKSPACE_CLEANUP_DIR names the mounted directory.
    workspaceCleanupDir: cleanupDirOf(env.WORKSPACE_CLEANUP_DIR),
    workspaceCleanupDry: switchOff(env.WORKSPACE_CLEANUP_DRY, 'WORKSPACE_CLEANUP_DRY'),
    workspaceKeepHours: hoursOf(env.WORKSPACE_KEEP_HOURS, 12, 'WORKSPACE_KEEP_HOURS'),
    workspaceKeepFailedHours: hoursOf(env.WORKSPACE_KEEP_FAILED_HOURS, 72, 'WORKSPACE_KEEP_FAILED_HOURS'),
    workspaceOrphanHours: hoursOf(env.WORKSPACE_ORPHAN_HOURS, 48, 'WORKSPACE_ORPHAN_HOURS'),
    // Disk guard, measured on the filesystem of WORKSPACE_CLEANUP_DIR: a warning notification at DISK_WARN_PERCENT, and no new run below DISK_MIN_FREE_GB.
    diskWarnPercent: diskPercentOf(env.DISK_WARN_PERCENT),
    diskMinFreeGb: diskFreeGbOf(env.DISK_MIN_FREE_GB),
    maxConcurrent: positiveInt(env.MAX_CONCURRENT, 4, 'MAX_CONCURRENT', MAX_CONTROL_CONCURRENT),
    maxConcurrentPerTier: positiveInt(
      env.MAX_CONCURRENT_PER_TIER,
      2,
      'MAX_CONCURRENT_PER_TIER',
      MAX_CONTROL_CONCURRENT,
    ),
    // Which repository gets the next free slot: weights per repository (JSON object, default 1), see Dispatcher.pickNext.
    repoWeights: parseRepoWeights(env.REPO_WEIGHTS),
    maxRunsPerHour: positiveInt(env.MAX_RUNS_PER_HOUR, 30, 'MAX_RUNS_PER_HOUR', MAX_CONTROL_RUNS_PER_HOUR),
    maxRunMs: positiveInt(env.MAX_RUN_MINUTES, 120, 'MAX_RUN_MINUTES', 1440) * 60000,
    // Follow-up runs (routes on pull requests) per issue before ForgeHands stops and asks a human.
    maxRounds,
    conflictRounds: positiveInt(env.CONFLICT_ROUNDS, 2, 'CONFLICT_ROUNDS', 100) as number,
    // From this round on a route with "escalate_to" runs with the stronger profile; by default only the last round.
    escalateFromRound: positiveInt(env.ESCALATE_FROM_ROUND, maxRounds, 'ESCALATE_FROM_ROUND', 100) as number,
    // To tell the pull request that the rounds are used up (needs both; otherwise ForgeHands only logs it).
    forgeAccess:
      forgeUrl && forgeToken
        ? {
            url: httpUrl(forgeUrl, env.FORGE_URL ? 'FORGE_URL' : 'FORGEJO_URL')
              .toString()
              .replace(/\/$/, ''),
            token: forgeToken,
          }
        : null,
    blockedLabel: env.BLOCKED_LABEL || 'ai:blocked',
    needsHumanLabel: env.NEEDS_HUMAN_LABEL || 'ai:needs-human',
    // OPERATOR_LABEL: the label of a ticket that only an operator can do (a token, a setting, access). No run starts on it (see operatorLabelOf).
    operatorLabel: operatorLabelOf(env.OPERATOR_LABEL),
    // When the default branch moves, open agent pull requests that fell behind and have no review or approval yet are brought up to
    // date (Forgejo's update, rebase style); one that conflicts gets a conflict round (route "on": "conflict"). 0 switches it off.
    updateBranches: env.UPDATE_BRANCHES !== '0',
    // A repository without any workflow file never reports a CI run, so a pull request there would never be reviewed: with this on (the
    // default) the review starts on the new commit without waiting. A repository with workflows is not affected. 0 switches it off.
    reviewWithoutCi: reviewSwitch(env.REVIEW_WITHOUT_CI),
    // A CI event of an agent pull request whose ticket is closed is dropped, and the pull request is closed too (on by default, 0 keeps it open).
    closePullOnClosedTicket: switchDefault(env.CLOSE_PULL_ON_CLOSED_TICKET, true, 'CLOSE_PULL_ON_CLOSED_TICKET'),
    // BRANCH_CLEANUP_MINUTES (default 0 = off, at most 1440): the sweep that deletes the branch of a merged agent pull request (agent/branch-cleanup.ts).
    branchCleanupMinutes: wholeOf(env.BRANCH_CLEANUP_MINUTES, 0, 'BRANCH_CLEANUP_MINUTES', 1440),
    // The forge's check result of a commit is what the reviewer is given and what a failed commit is refused by (agent/checks.ts). 0 switches it off.
    checksFromCi: checksFromCiOf(env.CHECKS_FROM_CI),
    // Off unless 1: a ticket whose declared files ('## Exact files' in its body) overlap those of an older open ticket or agent pull request waits.
    waitForSameFiles: switchOff(env.WAIT_FOR_SAME_FILES, 'WAIT_FOR_SAME_FILES'),
    // Wait this long after the last push to the default branch before looking at the pull requests (a merge is often followed by another).
    branchUpdateDelayMs: positiveInt(env.BRANCH_UPDATE_DELAY_SECONDS, 60, 'BRANCH_UPDATE_DELAY_SECONDS', 3600) * 1000,
    // At most one update of a pull request branch in this many minutes, however often the default branch moves.
    branchUpdateMinIntervalMs:
      positiveInt(env.BRANCH_UPDATE_MIN_INTERVAL_MINUTES, 30, 'BRANCH_UPDATE_MIN_INTERVAL_MINUTES', 1440) * 60000,
    // A merge needs a review comment for the current commit: it says "Verdict: OK" within its first 300 characters and has at least this
    // many characters (evidence, not a one-liner). A label alone is not a review.
    verdictSource: verdictSource as DirectConfig['verdictSource'],
    reviewerFamilyPolicy,
    // Off unless 1: the merge gate also applies the contract file of the repository, which can only add requirements (agent/contract-gate.ts).
    repoContractGate: switchOff(env.REPO_CONTRACT_GATE, 'REPO_CONTRACT_GATE'),
    // Off unless 1: a green pull request that leaves a mapped document unchanged gets a comment (agent/documentation-drift.ts).
    documentationDriftReport: switchOff(env.DOCUMENTATION_DRIFT_REPORT, 'DOCUMENTATION_DRIFT_REPORT'),
    // Off unless 1: a weekly ticket names what AGENTS.md mentions and the repository does not have (agent/agents-md-check.ts).
    agentsMdCheck: switchOff(env.AGENTS_MD_CHECK, 'AGENTS_MD_CHECK'),
    requiredApprovals,
    minReviewChars: positiveInt(env.MIN_REVIEW_CHARS, 300, 'MIN_REVIEW_CHARS', 20000),
    // An approval label without a verdict comment is checked again after this many seconds before it is taken off; 0 takes it off at once.
    approvalGraceMs:
      env.APPROVAL_GRACE_SECONDS === '0'
        ? 0
        : positiveInt(env.APPROVAL_GRACE_SECONDS, 90, 'APPROVAL_GRACE_SECONDS', 3600) * 1000,
    // A run whose conversation ends in `error` (the model failed, OpenHands was restarted) is started once more after a minute, this many
    // times, before it counts as failed; 0 switches it off. A run that stays failed is reported on the issue or pull request.
    // Out of quota: hold a tier back at most this long at a time, and give a job up once its quota has been out this long.
    quotaHoldMaxMs: positiveInt(env.QUOTA_HOLD_MAX_HOURS, 8, 'QUOTA_HOLD_MAX_HOURS', 48) * 3600000,
    quotaGiveUpMs: positiveInt(env.QUOTA_GIVE_UP_HOURS, 24, 'QUOTA_GIVE_UP_HOURS', 168) * 3600000,
    errorRetries: env.ERROR_RETRIES === '0' ? 0 : positiveInt(env.ERROR_RETRIES, 1, 'ERROR_RETRIES', 5),
    // A run that ends stuck or timed out is continued on its own conversation this many times (a message, then the run) before the next
    // stage: a round escalates (FAILURE_ESCALATE), anything else goes to the human. 0 switches it off.
    resumeAttempts: env.RESUME_ATTEMPTS === '0' ? 0 : positiveInt(env.RESUME_ATTEMPTS, 1, 'RESUME_ATTEMPTS', 5),
    // A paused run (an interruption, not a sign of a big ticket) continues on its conversation this many times, on a budget of its own.
    pauseResumes: env.PAUSE_RESUMES === '0' ? 0 : positiveInt(env.PAUSE_RESUMES, 3, 'PAUSE_RESUMES', 10),
    // A round that is still stuck, timed out or out of iterations after that starts once more on the profile of its escalate_to route, once per
    // head commit of the pull request. 0 switches it off.
    failureEscalate: failureEscalateOf(env.FAILURE_ESCALATE),
    // When a worker run on an issue ends without finishing (paused at its iteration limit, stuck, timed out) the issue is probably too big:
    // this label (the planner route, e.g. ai:plan) is added so that the planner splits it into slices. Empty: off, a human is called.
    splitLabel: env.SPLIT_LABEL?.trim() || null,
    // TICKET_PREFLIGHT (1 by default, 0 = off): a worker's ticket with a broken Steps, Files or Acceptance section starts no run (src/agent/preflight.ts).
    ticketPreflight: ticketPreflightOf(env.TICKET_PREFLIGHT),
    // TICKET_PREFLIGHT_BLOCK: the rules whose findings reject a ticket (default 2,3); the other findings are advisory and go into the prompt.
    ticketPreflightBlock: ticketPreflightBlockOf(env.TICKET_PREFLIGHT_BLOCK),
    // TICKET_SIZE_FILES and TICKET_SIZE_STEPS: the size budget of a worker's ticket (default 3 files, 6 steps); a bigger ticket goes back to the planner.
    ticketSizeFiles: positiveInt(env.TICKET_SIZE_FILES, 3, 'TICKET_SIZE_FILES', 50),
    ticketSizeSteps: positiveInt(env.TICKET_SIZE_STEPS, 6, 'TICKET_SIZE_STEPS', 50),
    // Finished runs are archived in OpenHands (tag archived=true, the other tags stay) this many days after they ended; 0 switches it off.
    archiveAfterDays: archiveDays(env.ARCHIVE_AFTER_DAYS),
    // REVERT_RETRIES (default 1, 0 = off, at most 5): after a revert of a ticket's merge is merged, the ticket is reopened and started again this many times.
    revertRetries: wholeOf(env.REVERT_RETRIES, 1, 'REVERT_RETRIES', 5),
    // REVIEW_SWEEP_MINUTES (default 10, 0 = off, at most 1440): the reconciler that starts the review of a head that has none (lost or deferred events).
    reviewSweepMinutes: wholeOf(env.REVIEW_SWEEP_MINUTES, 10, 'REVIEW_SWEEP_MINUTES', 1440),
    // STUCK_PR_MINUTES (default 90, 0 = off, at most 10080): the watchdog of the review sweep blocks an agent pull request that nothing moves on from.
    stuckPrMinutes: wholeOf(env.STUCK_PR_MINUTES, 90, 'STUCK_PR_MINUTES', 10080),
    // TICKET_STALL_MINUTES (default 180, 0 = off, at most 10080): the ticket watchdog of the review sweep restarts, then calls a human for, an open ticket
    // whose last run ended without a delivery (src/agent/review-sweep.ts, watchStalled).
    ticketStallMinutes: wholeOf(env.TICKET_STALL_MINUTES, 180, 'TICKET_STALL_MINUTES', 10080),
    // NEEDS_HUMAN_RUNS (default 3, 0 = off, at most 20): the runs in a row without a delivery after which the watchdog puts NEEDS_HUMAN_LABEL on a ticket.
    needsHumanRuns: wholeOf(env.NEEDS_HUMAN_RUNS, 3, 'NEEDS_HUMAN_RUNS', 20),
    // EPIC_GAP_REPLAN (default 2, 0 = off, at most 5): an epic the review found open goes back to the planner this many times (per epic, until it closes)
    // before the human is called. See src/agent/epic-gaps.ts.
    epicGapReplan: wholeOf(env.EPIC_GAP_REPLAN, 2, 'EPIC_GAP_REPLAN', 5),
    // Epic gap labels are compared case-insensitively; normalize once and keep the first occurrence of each label.
    epicGapLabels: [
      ...new Set(
        (env.EPIC_GAP_LABELS || '')
          .split(',')
          .map((label) => label.trim().toLowerCase())
          .filter(Boolean),
      ),
    ],
    // EPIC_GAP_MAX_TICKETS (default 3, 1 to 20): at most this many new small tickets in the second and later replan of an epic.
    epicGapMaxTickets: epicGapMaxTicketsOf(env.EPIC_GAP_MAX_TICKETS),
    // EPIC_GAP_STALL_MINUTES (default 180, 0 = off, at most 10080): after its replan run ended this long without new open sub-issues, an epic is decided
    // by the sweep of the dispatcher's tick (src/agent/epic-gaps.ts).
    epicGapStallMinutes: wholeOf(env.EPIC_GAP_STALL_MINUTES, 180, 'EPIC_GAP_STALL_MINUTES', 10080),
    // RECURRING_REASON_MIN (default 0 = off, at most 50): the same NOT OK point this many times in 14 days files one ticket for a check (src/agent/recurring.ts).
    recurringReasonMin: wholeOf(env.RECURRING_REASON_MIN, 0, 'RECURRING_REASON_MIN', 50),
    // DELETE_AFTER_DAYS (0 = off): the step after archiving, the OpenHands conversation of an archived run goes. A failed run may keep its
    // conversation longer (DELETE_FAILED_AFTER_DAYS), which is never shorter than DELETE_AFTER_DAYS when both are set.
    deleteAfterDays,
    deleteFailedAfterDays: deleteFailedDays || deleteAfterDays,
    ...runHistory,
    // The ledger sync (src/agent/ledger-sync.ts) asks the forge about the open tickets of the ledger this often; 0 switches it off.
    ...parseLedgerSync(env),
    // The status page and /status.json leave out closed tickets whose last activity is older than this many days (?all=1 shows them).
    statusHideDays: wholeOf(env.STATUS_HIDE_DAYS, 7, 'STATUS_HIDE_DAYS', 3650),
    // Each dashboard WebSocket client holds an open socket and gets a snapshot when it changes; the cap keeps a crowd of tabs from exhausting the process.
    dashboardMaxClients: positiveInt(env.DASHBOARD_WS_MAX_CLIENTS, 50, 'DASHBOARD_WS_MAX_CLIENTS', 1000),
    // The Forgejo login to mention in the comments that hand something to a human (and only there), so that Forgejo mails him when his
    // notification setting is "only on mention". Needs an agent user of its own: Forgejo does not mail the actor of an action.
    humanLogin,
    // A comment of HUMAN_LOGIN on an issue whose last run failed (or waits for him) starts that run again; this many times per issue and label.
    commentRestarts: commentRestartsOf(env.COMMENT_RESTARTS),
    // PLAN_ANSWER_RESTARTS: 0 to 20, default 5; a comment of HUMAN_LOGIN answers a planner that finished without sub-issues (0 switches it off).
    planAnswerRestarts: wholeOf(env.PLAN_ANSWER_RESTARTS, 5, 'PLAN_ANSWER_RESTARTS', 20),
    // DECISION_INBOX=1: a final hand-back becomes a typed decision that HUMAN_LOGIN answers (see src/agent/decision-workflow.ts).
    decisionInbox,
    // NUDGE_AT_PERCENT: a worker run that has used this share of its iteration limit without a branch ai/issue-<n> is told to stop exploring and
    // push (once per run). 0 switches it off. NUDGE_MESSAGE replaces the text of that message.
    nudgeAtPercent: nudgePercentOf(env.NUDGE_AT_PERCENT),
    nudgeMessage: nudgeMessageOf(env.NUDGE_MESSAGE),
    // NUDGE_TIMEOUT_SECONDS: a nudge is a message to a running conversation, which answers after the agent's current step: it gets this long.
    nudgeTimeoutMs: nudgeTimeoutOf(env.NUDGE_TIMEOUT_SECONDS),
    // STALL_ALERT_MINUTES (0 = off): work waits on a quota, the disk or a limit and nothing has started for this long, so the human is told once.
    stallAlertMinutes: wholeOf(env.STALL_ALERT_MINUTES, 90, 'STALL_ALERT_MINUTES', 10080),
    // IDLE_ALERT_HOURS (0 = off): hours without a start before the idle alarm.
    idleAlertHours: wholeOf(env.IDLE_ALERT_HOURS, 2, 'IDLE_ALERT_HOURS', 2500000000),
    // Notifications of ForgeHands' own (SMTP, webhook, digest) and whether the hand-over comments mention HUMAN_LOGIN, see src/notify.
    notify: parseNotify(env),
    // Whose security review comments count (comma separated logins, case-insensitive). Empty: the comment of anybody counts, which is fine for
    // the advisory display but not for two_keys, so two_keys needs it: the second key must be a user the author of the pull request does not control.
    securityReviewers: parseLogins(env.SECURITY_REVIEWERS),
    // Once a day, remind HUMAN_LOGIN of agent pull requests that wait for him (marked blocked, approved on a protected path, untouched):
    // after this many days, then at most once per this many days and REMIND_MAX times per pull request; 0 (default) switches it off.
    // STALE_LABEL is added after the last reminder.
    remindAfterDays: remindDays(env.REMIND_AFTER_DAYS),
    remindMax: positiveInt(env.REMIND_MAX, 3, 'REMIND_MAX', 100),
    staleLabel: env.STALE_LABEL?.trim() || null,
    approvedLabel: env.APPROVED_LABEL || 'ai:approved',
    // TWO_KEYS_HOLD_MINUTES (0 = off, at most a day): a merge that needs both keys waits this long after they agreed, so that the operator can
    // stop it. HOLD_LABEL on the pull request stops it for as long as it is there; taking it off starts a full hold again.
    twoKeysHoldMinutes: wholeOf(env.TWO_KEYS_HOLD_MINUTES, 0, 'TWO_KEYS_HOLD_MINUTES', 1440),
    holdLabel: env.HOLD_LABEL?.trim() || 'ai:hold',
    // TWO_KEYS_DAILY_LIMIT (0 = off, at most 100): merges through two keys per repository in the last 24 hours; the next one is handed to a human.
    twoKeysDailyLimit: wholeOf(env.TWO_KEYS_DAILY_LIMIT, 0, 'TWO_KEYS_DAILY_LIMIT', 100),
    // REVERT_ON_RED (1 by default, 0 = off) and REVERT_WINDOW_MINUTES (default 120): a red default branch within this long after a merge of
    // ForgeHands starts the revert, once, when a route of "on": "main_red" exists; without one the human is told instead.
    revertOnRed: switchDefault(env.REVERT_ON_RED, true, 'REVERT_ON_RED'),
    revertWindowMinutes: positiveInt(env.REVERT_WINDOW_MINUTES, 120, 'REVERT_WINDOW_MINUTES', 10080) as number,
    // REVERT_RATE_ALERT (percent, default off, 0 = off): a repository whose revert rate of the last 30 days is above it gets one `failed` notice a
    // day, once REVERT_RATE_MIN_MERGES merges (default 10) are in the window. See src/agent/revert-rate.ts.
    revertRateAlert: revertRateAlertOf(env.REVERT_RATE_ALERT),
    revertRateMinMerges: wholeOf(env.REVERT_RATE_MIN_MERGES, 10, 'REVERT_RATE_MIN_MERGES', 1000),
    // RERUN_TIMEOUT_MINUTES (default 30, 0 = off): a failed run that was green before the merge is rerun once; it may take this long. See Dispatcher.rerunBeforeRevert.
    rerunTimeoutMinutes: wholeOf(env.RERUN_TIMEOUT_MINUTES, 30, 'RERUN_TIMEOUT_MINUTES', 1440),
    // The labels that mark an issue to be reviewed and closed when its last dependency closes (route "on": "epic_done"): ai:plan, whose
    // planner run comes first, and ai:close, which has no run of its own and only asks for that closing review.
    // Pull requests of dependency bots (Renovate): Forgejo logins and, optionally, head branch prefixes (comma separated). They get the same
    // review and merge policy as agent pull requests, without a worker. A red commit starts a fix round only with BOT_FIX_ROUNDS (per pull request).
    botAuthors: new Set(
      (env.BOT_AUTHORS || '')
        .split(',')
        .map((value) => value.trim().replace(/^@/, '').toLowerCase())
        .filter(Boolean),
    ),
    botBranchPrefixes: (env.BOT_BRANCH_PREFIXES || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    // Only these repositories (comma separated owner/repository, each one of ALLOWED_REPOS) have bot pull requests; empty: all of them. A repository
    // whose bot pull requests the operator merges himself (and wants the forge's own mail for) is left out.
    botRepos: parseBotRepos(env.BOT_REPOS, allowedRepos),
    botFixRounds:
      env.BOT_FIX_ROUNDS === undefined || env.BOT_FIX_ROUNDS === '' || env.BOT_FIX_ROUNDS === '0'
        ? 0
        : (positiveInt(env.BOT_FIX_ROUNDS, 0, 'BOT_FIX_ROUNDS', 100) as number),
    epicCloseHoldRepos,
    epicManagedRepos,
    epicReviewers,
    epicReviewerMetadataToken,
    epicLabels: new Set(
      (env.EPIC_LABEL || 'ai:plan,ai:close')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
    pollMs: 15000,
    jobsFile: env.JOBS_FILE || dataFile.replace(/[^/\\]*$/, 'jobs.json'),
  };
}
