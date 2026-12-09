import { known, metrics } from '../metrics.ts';
import type { Job } from '../types.ts';
import type { Comment } from '../types/forge.ts';
import { classifyCloneHandback } from './clone-handback.ts';
import type { Dispatcher } from './dispatch.ts';
import { UNAVAILABLE_CODES } from './run-states.ts';

// The three places where the environment, not the code, can fail a run or a check.
export const INFRA_KINDS = ['provider', 'clone', 'ci'] as const;
export type InfraKind = (typeof INFRA_KINDS)[number];

// Three retries over two hours: long enough for a provider or runner outage to end, short enough that a real defect still reaches a human.
export const INFRA_RETRY_DELAYS_MS = [10 * 60_000, 30 * 60_000, 80 * 60_000];
export const INFRA_RETRY_LIMIT = INFRA_RETRY_DELAYS_MS.length;

// Codes that say the model provider could not be reached, on top of the gateway codes of UNAVAILABLE_CODES.
const PROVIDER_CODES = new Set([
  'LLMServiceUnavailableError',
  'LLMConnectionError',
  'APIConnectionError',
  'InternalServerError',
  'ServiceUnavailableError',
]);

// A provider outage is not a defect of the ticket: once the three retries are used, a provider failure is tried again every two hours, for
// up to seven days from its first failure, and only then reaches a human. Clone and CI failures keep the three retries.
export const PROVIDER_RETRY_INTERVAL_MS = 120 * 60_000;
export const PROVIDER_RETRY_WINDOW_MS = 7 * 24 * 3600_000;
// Minutes without a sign of life after which a model still being called counts as silent.
export const PROVIDER_SILENCE_MINUTES = 20;
// Silence threshold in milliseconds, derived from PROVIDER_SILENCE_MINUTES.
export const PROVIDER_SILENCE_MS = PROVIDER_SILENCE_MINUTES * 60_000;

/** Whole minutes the model has been silent, or null when it is not: no event, or an event that means the model is being called, is never silent. */
export function silentModelMinutes(
  events: { kind?: string; source?: string; timestamp?: string }[],
  runStart: number,
  now: number,
): number | null {
  const newest = events[0];
  const beingCalled =
    newest === undefined ||
    newest.kind === 'ObservationEvent' ||
    newest.kind === 'UserRejectObservation' ||
    newest.kind === 'AgentErrorEvent' ||
    newest.kind === 'SystemPromptEvent' ||
    (newest.kind === 'MessageEvent' && newest.source === 'user');
  if (!beingCalled) return null;
  const parsed = newest?.timestamp === undefined ? Number.NaN : Date.parse(newest.timestamp);
  const lastSign = Number.isNaN(parsed) ? runStart : Math.max(runStart, parsed);
  if (now - lastSign < PROVIDER_SILENCE_MS) return null;
  return Math.floor((now - lastSign) / 60_000);
}

/** Delay before the next infrastructure retry, or null once the retries are used up. */
export function infraBackoff(retries: number): number | null {
  return Number.isInteger(retries) && retries >= 0 && retries < INFRA_RETRY_LIMIT
    ? INFRA_RETRY_DELAYS_MS[retries]
    : null;
}

// Rate limit and iteration limit are not listed on purpose: they keep their own handling.
// The forge gives no other hint why a check failed, so classify from its description.
export function classifyCiStatuses(
  statuses: { context?: string; status?: string; state?: string; description?: string }[],
): boolean {
  const failed = statuses.filter((item) => ['failure', 'error'].includes(item.status ?? item.state ?? ''));
  if (failed.length === 0) return false;
  // Explicit infrastructure phrases anywhere in the description (the runner adds context such as durations), never a bare "runner":
  // a code diagnostic can name the runner too, and the vetoes below win over any of these phrases.
  const infrastructure =
    /\b(?:timed out|timeout|exceeded the timeout|lost connection|no runners?(?: available)?|cancelled by the runner|internal error|runner (?:error|lost connection|disconnected|was lost|is unavailable))\b/i;
  const codeFailure = (description: string): boolean =>
    /\b(?:Test Suites:\s*|Test Files\s+)[1-9]\d*\s+failed\b|^\s*\S+\.[cm]?[jt]sx?(?::\d+){0,2}:\s+[^\r\n]+\(@?[\w-]+\/[\w-]+\)\s*$|\bAssertionError\b|\bassertion (?:failed|error)\b|\b(?:test|hook) timeout\b|\btimeout of \d+\s*ms\b|\bexpected\b.{0,80}\bto (?:be|equal|have|include|match|throw)\b|\b(?:AssertionError\s*:|ESLint found \d+ problems?\b|(?:lint|linter|eslint|typecheck|type checking)\s*:)/i.test(
      description,
    ) ||
    /\b(?:FAIL\s+\S+\.(?:spec|test)\.[jt]sx?|(?:tests?|lint|linter|eslint|typecheck|type checking)(?:\s*:\s*|\s+)(?:failed|error|errors|failure|failures)|(?:failed|error|errors|failure|failures)\s+(?:tests?|lint|linter|eslint|typecheck|type checking))\b/i.test(
      description,
    );
  const tapFailure = /^[ \t]*not ok\b/im;
  const nodeTestFailure = /^[ \t]*✖[ \t]+[^\r\n]+[ \t]+\(\d+(?:\.\d+)?ms\)[ \t]*$/m;
  const eslintStylishDiagnostic =
    /^[ \t]*\d+:\d+[ \t]+(?:error|warning)[ \t]+[^\r\n]+[ \t]{2,}@?[\w-]+(?:\/[\w-]+)?[ \t]*$/m;
  return failed.every(
    ({ description }) =>
      description !== undefined &&
      !codeFailure(description) &&
      !tapFailure.test(description) &&
      !nodeTestFailure.test(description) &&
      !eslintStylishDiagnostic.test(description) &&
      infrastructure.test(description.trim()),
  );
}

export function classifyProviderError(code: string | undefined): boolean {
  return code !== undefined && (UNAVAILABLE_CODES.has(code) || PROVIDER_CODES.has(code));
}

// A successful OpenHands terminal state can still mean that planning stopped at checkout or the model provider.
// Use the last unambiguous in-run comment by the forge agent, not the ticket body, an older report, or another author.
export function classifyPlannerInfraComment(
  comments: Comment[],
  agentLogin: string | null | undefined,
  started: number,
  now: number,
): 'clone' | 'provider' | null {
  const agent = agentLogin?.trim().toLowerCase();
  if (!agent) return null;
  let latest: Comment | undefined;
  let latestAt = -Infinity;
  let tied = false;
  for (const comment of comments) {
    if (comment.user?.login?.trim().toLowerCase() !== agent) continue;
    const at = Date.parse(comment.created_at);
    if (!Number.isFinite(at)) return null;
    if (at < started || at > now) continue;
    if (at > latestAt) {
      latest = comment;
      latestAt = at;
      tied = false;
    } else if (at === latestAt) {
      // Forge timestamps can have one-second resolution: an unorderable pair cannot tell us the final outcome.
      if (typeof comment.id !== 'number' || typeof latest?.id !== 'number' || comment.id === latest.id) tied = true;
      else if (comment.id > latest.id) latest = comment;
    }
  }
  if (tied || !latest || typeof latest.body !== 'string' || latest.body.length > 10_000) return null;
  const lines = latest.body.trim().split(/\r?\n/);
  const attribution = lines[0].trim().replace(/^[*_]+|[*_]+$/g, '');
  if (/^This comment was created by an AI agent \(OpenHands\) on behalf of [^\r\n]+\.$/.test(attribution))
    lines.shift();
  const first = lines.findIndex((line) => line.trim() !== '');
  if (first === -1) return null;
  // Only an explicit first-line planning blocker qualifies. A quoted example or a progress report does not.
  const heading = lines[first]
    .trim()
    .replace(/^[#* _-]+/, '')
    .replace(/[*_]+/g, '');
  if (
    !/^(?:planning is blocked|planning blocked|could not complete planning|unable to complete planning)\b/i.test(
      heading,
    )
  )
    return null;
  const detail = [heading];
  for (const line of lines.slice(first + 1)) {
    if (/^\s*(?:>|`{3}|~{3})/.test(line)) break;
    detail.push(line);
  }
  const explanation = detail.join(' ');
  if (
    /\b(?:failed to (?:clone|check out|checkout)|(?:clone|checkout)(?: (?:attempt|operation))? (?:failed|timed out)|git clone.{0,100}\b(?:fatal:|repository not found|could not read from remote))\b/i.test(
      explanation,
    )
  )
    return 'clone';
  const code = explanation.match(/\b[A-Z][A-Za-z]+(?:Error|Unavailable)\b/g) ?? [];
  if (
    code.some(classifyProviderError) ||
    /\b(?:model|llm) provider (?:is unavailable|was unavailable|timed out|could not be reached)\b/i.test(explanation)
  )
    return 'provider';
  return null;
}

export function countInfraFailure(kind: string): void {
  metrics.inc('forgehands_infra_failures_total', { kind: known(kind, INFRA_KINDS) });
}

/** Shorten an existing scheduled provider retry window in place, never extend it or remove it. */
export function clipProviderRetryWait(job: Job, now: number): void {
  const wait = job.provider_retry_wait;
  if (wait === undefined) return;
  wait.until = Math.max(wait.from, Math.min(wait.until, now));
}

export async function retryInfra(_host: unknown, job: Job, kind: InfraKind, now: number): Promise<boolean> {
  const retries = (job.infra_retry ?? 0) + (job.clone_retries ?? 0);
  job.infra_retry = retries + 1;
  delete job.clone_retries;
  const failures = (job.infra_failures ??= {});
  failures[kind] = (failures[kind] ?? 0) + 1;
  job.infra_kind = kind;
  countInfraFailure(kind);
  job.infra_since ??= now;
  let delay = infraBackoff(retries);
  if (delay === null && kind === 'provider' && now - job.infra_since < PROVIDER_RETRY_WINDOW_MS)
    delay = PROVIDER_RETRY_INTERVAL_MS;
  if (delay === null) return false;
  if (kind === 'provider') job.provider_retry_wait = { from: now, until: now + delay };
  // The next try starts on the job's own route again, so that it can fall back once more when that provider is still down.
  Object.assign(job, {
    status: 'queued',
    started: undefined,
    conversation_id: undefined,
    finished: undefined,
    fell_back: undefined,
    result: undefined,
    next_try: now + delay,
    retry_at: now + delay,
  });
  return true;
}

// Only the run's own ticket or pull request can supply evidence for this check.
export async function detectCloneFailure(
  host: Pick<Dispatcher, 'forge' | 'config' | 'logger' | 'now' | 'reportCloneFailure'>,
  job: Job,
): Promise<boolean> {
  const { event, started: runStarted, conversation_id: conversation } = job;
  if (!host.config.forgejo || !event || runStarted === undefined || !conversation) return false;
  const repository = event.repository.full_name;
  const pull = event.pull_request;
  const issue = pull?.number ?? event.issue.number;
  let agentLogin: string | null;
  let comments: Comment[];
  try {
    agentLogin = (await host.forge.agentLogin?.()) ?? null;
    if (!agentLogin) return false;
    comments = await host.forge.listComments(repository, issue, 50, pull ? 'pull' : 'issue');
  } catch {
    host.logger.error('could not read clone failure evidence for ' + job.key);
    return false;
  }

  const now = host.now();
  for (const comment of comments) {
    // Unlike delivery, clone detection must not count a comment from before this run.
    if (Date.parse(comment.created_at) < runStarted) continue;
    const report = classifyCloneHandback({
      comment: { login: comment.user?.login, created_at: comment.created_at, body: comment.body },
      agentLogin,
      runStarted,
      now,
      repository,
      issue,
      conversation,
      scope: pull ? 'pull_request' : 'ticket',
      concurrentRuns: 0,
    });
    if (report) {
      await host.reportCloneFailure(report, repository);
      return true;
    }
  }
  return false;
}
