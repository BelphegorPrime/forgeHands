import { randomUUID } from 'node:crypto';
import { join, posix } from 'node:path';
import { z } from 'zod';
import type { CloneBreaker } from '../agent/clone-breaker.ts';
import { controlBlocks } from '../agent/control.ts';
import type { ProviderBreaker } from '../agent/provider-breaker.ts';
import type { Scheduler } from '../agent/scheduler.ts';
import { isDry } from '../dry.ts';
import { readCappedBody } from '../forge/knowledge.ts';
import { metrics } from '../metrics.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, Job, Logger, Route } from '../types.ts';
import { decodeWith } from '../utils/decoder.ts';
import { asRecord } from '../utils/records.ts';
import { currentReleasePlan, publishReleasePlanAgentAnswer, releasePlanAgentInput } from './plan-generator.ts';
import { planKey, withPrivatePlanDirectory } from './plan-intake.ts';
import { readSlot, reservePlanSlot } from './plan-slot.ts';

// What the release plan agent reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally.
export interface ReleasePlanHost {
  config: DirectConfig;
  jobs: JobLedger;
  logger: Logger;
  now: () => number;
  forge: Forge;
  api(method: string, path: string, body?: unknown, repository?: string, timeoutMs?: number): Promise<Response>;
  route(label: string): Route;
  scheduler: Pick<Scheduler, 'hasRoom'>;
  cloneBreaker: Pick<CloneBreaker, 'holds'>;
  providerBreaker: Pick<ProviderBreaker, 'snapshot'>;
}

export const RELEASE_PLAN_AGENT_LABEL = 'forgehands:release-plan-agent';
const agentEvent = 'release.plan.requested';
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const sha = (s: unknown): s is string => typeof s === 'string' && shaPattern.test(s);
const validId = (id: unknown): id is string => typeof id === 'string' && idPattern.test(id);
// The saved session of this run. Its profile is compared with the job's profile by the caller.
export const decodeSession = decodeWith(
  z.looseObject({
    id: z.string().regex(idPattern),
    profile: z.unknown().optional(),
    commit: z.string().regex(shaPattern),
    baseline: z.string(),
  }),
);
// A response that is not an object reads as no fields, so a lookup on it yields undefined.
const decodeWireObject = decodeWith(z.record(z.string(), z.unknown()));
async function wireRecord(response: Response, cap: number): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error('OpenHands proposal request failed');
  const raw = await readCappedBody(response, cap);
  if (raw === null) throw new Error('OpenHands proposal response too large');
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  return decodeWireObject(data).ok ? (data as Record<string, unknown>) : {};
}

// The release and hotfix flow is Forgejo-only (FORGEJO_RELEASE_*): it reads Forgejo's own statuses and reviews, so it checks the forge by name.
export function acceptsReleasePlanAgent(config: DirectConfig, repository: string) {
  return (
    !!config.releasePlanProfile &&
    config.releasePlanFrom != null &&
    config.forge === 'forgejo' &&
    config.allowedRepos.has(repository) &&
    [...config.releaseRepos.keys()].some((value) => value.toLowerCase() === repository) &&
    !isDry(config, repository)
  );
}

export function isReleasePlanAgentJob(job: Job) {
  return job.label === RELEASE_PLAN_AGENT_LABEL || job.event.type === agentEvent;
}

export function addReleasePlanAgentJob(host: ReleasePlanHost, repository: string, issue: number) {
  const key = repository + '#' + issue + ':' + RELEASE_PLAN_AGENT_LABEL;
  if (!acceptsReleasePlanAgent(host.config, repository) || !Number.isSafeInteger(issue) || issue < 1)
    return { status: 'ignored' } as const;
  if (host.jobs.list().some((job) => job.key === key)) return { status: 'duplicate' } as const;
  const job = host.jobs.add({
    key,
    label: RELEASE_PLAN_AGENT_LABEL,
    status: 'queued',
    created: host.now(),
    // No issue body, repo checkout, data or credentials in the persisted job.
    event: {
      type: agentEvent,
      source: 'forgejo',
      label: RELEASE_PLAN_AGENT_LABEL,
      repository: { full_name: repository, clone_url: null, html_url: null, default_branch: null },
      issue: { number: issue, title: 'Themed release proposal', body: '', html_url: null, comments: 0, labels: [] },
      sender: { login: null },
      release_plan_profile: host.config.releasePlanProfile!,
    },
  });
  return { status: 'queued', job } as const;
}

function admitted(host: ReleasePlanHost, job: Job) {
  return (
    job.label === RELEASE_PLAN_AGENT_LABEL &&
    job.event.type === agentEvent &&
    job.event.source === 'forgejo' &&
    !job.event.pull_request &&
    job.event.release_plan_profile === host.config.releasePlanProfile &&
    acceptsReleasePlanAgent(host.config, job.event.repository.full_name)
  );
}

function finish(job: Job, now: number, status: 'done' | 'failed', result: string) {
  Object.assign(job, { status, result, finished: now });
  return true;
}

export async function startReleasePlanAgent(host: ReleasePlanHost, job: Job, now: number) {
  if (job.status !== 'queued') return false;
  if (!admitted(host, job)) return finish(job, now, 'failed', 'release_plan_disabled');
  // No checkout happens here, so this run cannot act as the clone breaker's half-open trial.
  if (!host.scheduler.hasRoom(job, now) || host.cloneBreaker.holds()) return false;
  // The proposal profile is independently selected and cannot validate the ordinary worker tier as a trial.
  if (host.providerBreaker.snapshot(host.route(job.label).tier).state !== 'closed') return false;
  const { repository, issue, release_plan_profile: profile } = job.event;
  const repo = repository.full_name;
  const directory = host.config.dataFile + '.release-plans';
  const slot = planKey(repo, issue.number) + '.agent';
  try {
    return await withPrivatePlanDirectory(directory, async () => {
      const current = await currentReleasePlan(directory, host.forge, repo, issue.number);
      if (!current) return finish(job, now, 'failed', 'release_plan_request_changed');
      const previous = await readSlot(join(directory, slot + '.session'));
      if (previous !== null) {
        const saved = decodeSession(JSON.parse(previous));
        if (!saved.ok || saved.value.profile !== profile)
          return finish(job, now, 'failed', 'release_plan_agent_receipt_invalid');
        Object.assign(job, {
          status: 'running',
          conversation_id: saved.value.id,
          started: now,
          releasePlanInput: { commit: saved.value.commit, baseline: saved.value.baseline },
        });
        return true;
      }
      const input = await releasePlanAgentInput(host.forge, current);
      if (controlBlocks(host.jobs, job) || !admitted(host, job)) return false;
      if ((await reservePlanSlot(directory, slot + '.attempt', profile!)) !== 'won')
        return finish(job, now, 'failed', 'release_plan_agent_start_unconfirmed');
      let outcome: 'confirmed' | 'client_error' | 'unconfirmed' = 'unconfirmed';
      try {
        const response = await host.api(
          'POST',
          '/api/conversations',
          {
            agent_profile_id: profile,
            workspace: { working_dir: posix.join(host.config.workspaceDir, '.release-plan-' + randomUUID()) },
            max_iterations: 8,
            tags: { source: 'forgehands', issue: String(issue.number), release_plan: 'proposal-only' },
            initial_message: { role: 'user', run: true, content: [{ type: 'text', text: input.prompt }] },
            secrets: {},
          },
          repo,
        );
        if (!response.ok && response.status >= 400 && response.status < 500 && response.status !== 408)
          outcome = 'client_error';
        const info = await wireRecord(response, 64 * 1024);
        if (!validId(info.id)) return finish(job, now, 'failed', 'release_plan_agent_start_unconfirmed');
        const result = await reservePlanSlot(
          directory,
          slot + '.session',
          JSON.stringify({
            id: info.id,
            profile,
            commit: input.commit,
            baseline: input.baseline,
          }),
        );
        if (result !== 'won') return finish(job, now, 'failed', 'release_plan_agent_receipt_invalid');
        outcome = 'confirmed';
        Object.assign(job, {
          status: 'running',
          conversation_id: info.id,
          started: now,
          releasePlanInput: { commit: input.commit, baseline: input.baseline },
        });
        return true;
      } finally {
        metrics.inc('forgehands_openhands_start_requests_total', { kind: 'release_plan', outcome });
      }
    });
  } catch {
    // The local attempt slot prevents repeating an ambiguous start, even after restart.
    return finish(job, now, 'failed', 'release_plan_agent_unavailable');
  }
}

async function pauseExpiredAgent(host: ReleasePlanHost, job: Job, now: number, path: string, repo: string) {
  if (!job.started || now - job.started < Math.min(host.config.maxRunMs, 10 * 60_000)) return false;
  try {
    if ((await host.api('POST', path + '/pause', undefined, repo)).ok)
      return finish(job, now, 'failed', 'release_plan_agent_incomplete');
  } catch {
    // No confirmation; keep holding its slot and try again on the next pass.
  }
  return false;
}

const finishTool = new Set(['FinishAction', 'FinishTool', 'Finish']);
export function finalAgentText(payload: Record<string, unknown>) {
  if (payload.next_page_id || !Array.isArray(payload.items) || payload.items.length > 40)
    throw new Error('unbounded proposal conversation');
  let answer = '';
  for (const raw of payload.items) {
    const event = asRecord(raw);
    if (event.kind === 'ConversationErrorEvent') throw new Error('proposal conversation error');
    if (event.kind === 'ActionEvent') {
      const action = asRecord(event.action);
      if (!finishTool.has(String(action.kind ?? ''))) throw new Error('unexpected proposal tool activity');
    }
    const message = asRecord(event.llm_message);
    if (
      event.kind === 'MessageEvent' &&
      (event.source === 'agent' || event.source === 'assistant') &&
      message.role === 'assistant' &&
      Array.isArray(message.content)
    ) {
      if (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length))
        throw new Error('unexpected proposal tool calls');
      const parts = message.content.map(asRecord);
      if (parts.some((part) => part.type !== 'text' || typeof part.text !== 'string'))
        throw new Error('unexpected proposal response content');
      const text = parts
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (text) answer = text;
    }
  }
  return answer;
}

export async function pollReleasePlanAgent(host: ReleasePlanHost, job: Job, now: number) {
  if (
    !admitted(host, job) ||
    !validId(job.conversation_id) ||
    !job.releasePlanInput ||
    !sha(job.releasePlanInput.commit) ||
    typeof job.releasePlanInput.baseline !== 'string' ||
    !job.started
  )
    return finish(job, now, 'failed', 'release_plan_agent_receipt_invalid');
  const repo = job.event.repository.full_name;
  const directory = host.config.dataFile + '.release-plans';
  const path = '/api/conversations/' + encodeURIComponent(job.conversation_id);
  try {
    const saved = await withPrivatePlanDirectory(directory, async () =>
      decodeSession(
        JSON.parse(
          (await readSlot(join(directory, planKey(repo, job.event.issue.number) + '.agent.session'))) ?? 'null',
        ),
      ),
    );
    if (
      !saved.ok ||
      saved.value.id !== job.conversation_id ||
      saved.value.profile !== job.event.release_plan_profile ||
      saved.value.commit !== job.releasePlanInput.commit ||
      saved.value.baseline !== job.releasePlanInput.baseline
    )
      return finish(job, now, 'failed', 'release_plan_agent_receipt_invalid');
  } catch {
    return finish(job, now, 'failed', 'release_plan_agent_receipt_invalid');
  }
  let state: unknown;
  try {
    const observed = await wireRecord(await host.api('GET', path, undefined, repo), 128 * 1024);
    if (observed.id !== undefined && observed.id !== job.conversation_id)
      return finish(job, now, 'failed', 'release_plan_agent_receipt_invalid');
    state = observed.execution_status;
  } catch {
    return pauseExpiredAgent(host, job, now, path, repo);
  }
  if (state !== 'finished') {
    if (['error', 'stuck', 'deleted', 'paused', 'max_iterations'].includes(String(state)))
      return finish(job, now, 'failed', 'release_plan_agent_incomplete');
    return pauseExpiredAgent(host, job, now, path, repo);
  }
  if (controlBlocks(host.jobs, job)) return false;
  try {
    const data = await wireRecord(
      await host.api('GET', path + '/events/search?limit=40&sort_order=TIMESTAMP_ASC', undefined, repo),
      256 * 1024,
    );
    const result = await publishReleasePlanAgentAnswer(
      directory,
      host.forge,
      repo,
      job.event.issue.number,
      job.releasePlanInput.baseline,
      job.releasePlanInput.commit,
      finalAgentText(data),
      host.config.releaseBreakingMajorProposal === true,
    );
    if (result.status === 'proposed') return finish(job, now, 'done', 'release_plan_proposed');
    host.logger.error('Release plan suggestion withheld: ' + result.reason);
    return finish(job, now, 'failed', result.reason);
  } catch {
    return finish(job, now, 'failed', 'release_plan_agent_result_invalid');
  }
}
