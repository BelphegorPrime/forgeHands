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
const PROVIDER_CODES = new Set(['LLMServiceUnavailableError', 'LLMConnectionError', 'APIConnectionError', 'InternalServerError', 'ServiceUnavailableError']);

/** Delay before the next infrastructure retry, or null once the retries are used up. */
export function infraBackoff(retries: number): number | null {
  return Number.isInteger(retries) && retries >= 0 && retries < INFRA_RETRY_LIMIT ? INFRA_RETRY_DELAYS_MS[retries] : null;
}

// Rate limit and iteration limit are not listed on purpose: they keep their own handling.
// The forge gives no other hint why a check failed, so classify from its description.
export function classifyCiStatuses(statuses: { context?: string; status?: string; state?: string; description?: string }[]): boolean {
  const failed = statuses.filter(item => ['failure', 'error'].includes(item.status ?? item.state ?? ''));
  if (failed.length === 0) return false;
  // Match runner/job status messages, not keywords embedded in test diagnostics.
  const infrastructure = /^(?:(?:has been )?cancelled\s*:\s*)?(?:(?:(?:[\w-]+[ \t]+)*job[ \t]+)?(?:timed out|timeout|exceeded the timeout)(?:[ \t]+after[ \t]+\d+(?:\.\d+)?[ \t]*(?:ms|s|m|h|seconds?|minutes?|hours?))?(?: on (?:the )?runner)?(?: while waiting for (?:checkout|(?:an? |the )?(?:available )?runner))?|no runner(?:s)?(?: available)?(?: for [\w -]+)?|(?:cancelled by the runner|(?:the )?runner (?:lost connection(?: to Forgejo)?|disconnected|was lost|is unavailable)|(?:the )?runner error(?:\s*:\s*(?:failed to (?:start|run|execute) (?:the |a )?job|(?:lost connection|disconnected)(?: to Forgejo)?))?|lost connection(?: to (?:the )?runner)?|(?:runner )?internal error))[.!]?$/i;
  const codeFailure = (description: string): boolean => /\b(?:Test Suites:\s*|Test Files\s+)[1-9]\d*\s+failed\b|^\s*\S+\.[cm]?[jt]sx?(?::\d+){0,2}:\s+[^\r\n]+\(@?[\w-]+\/[\w-]+\)\s*$|\bAssertionError\b|\bassertion (?:failed|error)\b|^\s*not ok\b|\b(?:AssertionError\s*:|ESLint found \d+ problems?\b|(?:lint|linter|eslint|typecheck|type checking)\s*:)/i.test(description) || /\b(?:FAIL\s+\S+\.(?:spec|test)\.[jt]sx?|(?:tests?|lint|linter|eslint|typecheck|type checking)(?:\s*:\s*|\s+)(?:failed|error|errors|failure|failures)|(?:failed|error|errors|failure|failures)\s+(?:tests?|lint|linter|eslint|typecheck|type checking))\b/i.test(description);
  return failed.every(item => item.description !== undefined && !codeFailure(item.description) && infrastructure.test(item.description.trim()));
}

export function classifyProviderError(code: string | undefined): boolean {
  return code !== undefined && (UNAVAILABLE_CODES.has(code) || PROVIDER_CODES.has(code));
}

export function countInfraFailure(kind: string): void {
  metrics.inc('forgehands_infra_failures_total', { kind: known(kind, INFRA_KINDS) });
}

export async function retryInfra(_host: unknown, job: Job, kind: InfraKind, now: number): Promise<boolean> {
  const retries = (job.infra_retry ?? 0) + (job.clone_retries ?? 0);
  job.infra_retry = retries + 1;
  delete job.clone_retries;
  const failures = job.infra_failures ??= {};
  failures[kind] = (failures[kind] ?? 0) + 1;
  job.infra_kind = kind;
  countInfraFailure(kind);
  const delay = infraBackoff(retries);
  if (delay === null) return false;
  Object.assign(job, { status: 'queued', started: undefined, conversation_id: undefined, finished: undefined,
    result: undefined, next_try: now + delay, retry_at: now + delay });
  return true;
}

// Only the run's own ticket or pull request can supply evidence for this check.
export async function detectCloneFailure(
  host: Pick<Dispatcher, 'forge' | 'config' | 'logger' | 'now' | 'reportCloneFailure'>, job: Job,
): Promise<boolean> {
  const { event, started: runStarted, conversation_id: conversation } = job;
  if (!host.config.forgejo || !event || runStarted === undefined || !conversation) return false;
  const repository = event.repository.full_name;
  const pull = event.pull_request;
  const issue = pull?.number ?? event.issue.number;
  let agentLogin: string | null;
  let comments: Comment[];
  try {
    agentLogin = await host.forge.agentLogin?.() ?? null;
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
      agentLogin, runStarted, now, repository, issue, conversation,
      scope: pull ? 'pull_request' : 'ticket', concurrentRuns: 0,
    });
    if (report) {
      await host.reportCloneFailure(report, repository);
      return true;
    }
  }
  return false;
}
