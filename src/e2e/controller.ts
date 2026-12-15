// The end-to-end suite as ForgeHands runs it: only on demand through POST /e2e/run, one run at a
// time, with the result kept in the ledger, the gauge, the status section and a
// notification of kind `failed` for every scenario that fails. The suite is off unless E2E_REPO names a test repository.
import { randomUUID } from 'node:crypto';
import { isDry } from '../dry.ts';
import type { Notify } from '../notify/index.ts';
import { completedE2eRecord, type JobLedger } from '../store/job-store.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, E2eLedger, E2eRecord, Job, JobStatus, Logger, ProviderWait } from '../types.ts';
import { parseSemVer } from '../release/semver.ts';
import { ticketKey } from '../utils/keys.ts';
import type { Scenario } from './format.ts';
import { type E2eForge, e2eForgeOf, type LedgerPort, type TicketRun } from './port.ts';
import { recoverSuite, runSuite, type ScenarioResult, suiteIssues } from './runner.ts';
import { selectScenarios } from './scenarios.ts';
import { recordCandidate, runIsGreen } from './verdict.ts';

export interface E2eDeps {
  config: DirectConfig;
  forge: Forge;
  jobs: JobLedger;
  notifier: Notify;
  /** The ForgeHands version (package.json): the live result records the version it tested. */
  version: string;
  logger: Logger;
  quiesce?: (repository: string, tickets: number[], pulls: number[]) => Promise<void>;
  now?: () => number;
  providerHoldOf?: LedgerOptions['providerHoldOf'];
  /** Drops the queued runs of an issue (ForgeHands' dispatcher; see TicketCleanup.dropQueuedOf). Without it a closed ticket's queued run starts later. */
  dropQueued?: (repository: string, issue: number) => Promise<number>;
  /** Told the number of each ticket a run creates (the dispatcher leaves such tickets to the suite: no ticket watchdog). */
  exempt?: (repository: string, number: number) => void;
  /** Replaces the scenarios of E2E_SCENARIOS (tests). */
  scenarios?: Scenario[];
  /** How often a wait looks again (default 30 s). */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** What the status page and /status.json show of the suite. */
export interface E2eState {
  repository: string;
  scenarios: string[];
  version: string;
  running: { trigger: 'start' | 'manual'; since: string } | null;
  interrupted: { version: string; trigger: 'start' | 'manual'; scenario: string | null; at: string } | null;
  last: {
    version: string;
    trigger: 'start' | 'manual';
    at: string;
    error: string | null;
    results: {
      scenario: string;
      ok: boolean | null;
      reason: string | null;
      cleanup: 'ok' | 'failed';
      cleanup_reason: string | null;
      cleanup_note: string | null;
      notes: string | null;
      failed_step: number | null;
      at: string;
    }[];
  } | null;
}

/** Why a run did not start: the suite is off, this repository is in a dry run, the forge cannot run it (GitLab), or a run is going. */
export type StartResult =
  | { status: 'started'; done: Promise<void>; scenarios: string[] }
  | { status: 'off' | 'dry_run' | 'unsupported' | 'busy' };

type LedgerOptions = {
  providerHoldOf?: (job: Job, now: number) => ProviderWait | undefined;
  now?: () => number;
};

// The runs of an issue, read from the ledger (every run it ever started, kept 30 days) and the queue. A run counts under an issue route (a
// route of kind `issue`: the worker label, its escalation, the fallbacks), or under one label when a predicate names it. A run that was only
// queued and never started is not a run.
export function ledgerOf(
  jobs: JobLedger,
  routes: Map<string, { kind?: string }>,
  dropQueued: (repository: string, issue: number) => Promise<number>,
  options: LedgerOptions = {},
): LedgerPort {
  const isIssueRoute = (label: string): boolean => routes.get(label)?.kind === 'issue';
  const ticketJobs = (repository: string, issue: number) => {
    const prefix = ticketKey(repository, issue) + ':';
    return jobs.list().filter((job) => job.key.toLowerCase().startsWith(prefix));
  };
  const started = (status: JobStatus, startedAt?: number): boolean =>
    Boolean(startedAt) || status === 'running' || status === 'done' || status === 'failed';
  return {
    runsOf(repository, issue, label) {
      return ticketJobs(repository, issue).filter(
        (job) =>
          (label === undefined ? isIssueRoute(job.label) : job.label === label) && started(job.status, job.started),
      ).length;
    },
    revertRestartsOf(repository, issue) {
      return ticketJobs(repository, issue).filter(
        (job) => isIssueRoute(job.label) && job.event?.revert_retry === true && started(job.status, job.started),
      ).length;
    },
    runsStateOf(repository, issue) {
      const now = (options.now ?? Date.now)();
      const active = jobs.list(true);
      return ticketJobs(repository, issue)
        .filter((job) => isIssueRoute(job.label))
        .map((job): TicketRun => {
          const retry = job.provider_retry_wait;
          const hold = options.providerHoldOf?.(job, now);
          const waits = [retry, hold].filter(
            (wait): wait is ProviderWait => wait !== undefined && wait.until > wait.from,
          );
          const degraded =
            retry !== undefined ||
            hold !== undefined ||
            job.provider_fell_back === true ||
            (job.provider_fallbacks ?? 0) > 0;
          return {
            label: job.label,
            status: job.status,
            created: job.created,
            ...(job.started === undefined ? {} : { started: job.started }),
            ...(job.finished === undefined ? {} : { finished: job.finished }),
            ...(job.fell_back === undefined ? {} : { fell_back: job.fell_back }),
            ...(job.retry_at === undefined ? {} : { retry_at: job.retry_at }),
            ...(degraded ? { provider_degraded: true } : {}),
            ...(waits.length ? { provider_waits: waits } : {}),
            // The runs that go first: the running ones, and the queued ones created before this one.
            ahead:
              job.status === 'queued' || job.status === 'waiting'
                ? active.filter(
                    (other) =>
                      other !== job &&
                      (other.status === 'running' || (other.status === 'queued' && other.created < job.created)),
                  ).length
                : 0,
            why:
              job.event?.revert_retry === true
                ? 'revert restart'
                : job.escalated
                  ? 'escalated after ' + (job.escalated_after || 'an empty run')
                  : job.delivery_retry
                    ? 'delivery retry'
                    : 'first run',
          };
        });
    },
    dropQueued: (repository, issue) => dropQueued(repository, issue),
  };
}

export class E2eController {
  private readonly deps: E2eDeps;
  private busy: { trigger: 'start' | 'manual'; since: number } | null = null;

  private recovering = false;

  constructor(deps: E2eDeps) {
    this.deps = deps;
  }

  get repository(): string | null {
    return this.deps.config.e2e.repository;
  }

  /** The scenarios a run takes, in order. */
  scenarios(): Scenario[] {
    return this.deps.scenarios ?? selectScenarios(this.deps.config.e2e.scenarios);
  }

  /** Starts a run in the background, unless it may not run now. `done` resolves when the run is over (it never rejects). */
  start(trigger: 'start' | 'manual'): StartResult {
    const { config, forge, jobs } = this.deps;
    const repository = config.e2e.repository;
    if (!repository) return { status: 'off' };
    if (isDry(config, repository)) return { status: 'dry_run' };
    const e2eForge = e2eForgeOf(forge);
    if (!e2eForge) return { status: 'unsupported' };
    if (this.busy || this.recovering || jobs.meta.e2e?.running) return { status: 'busy' };
    const scenarios = this.scenarios();
    this.busy = { trigger, since: this.now() };
    // `done` never rejects: a run that breaks is logged, and the next start is not blocked by it.
    const done = this.execute(
      trigger,
      e2eForge,
      scenarios,
      ledgerOf(jobs, config.routes, (repo, issue) => this.dropQueued(repo, issue), {
        providerHoldOf: this.deps.providerHoldOf,
        now: () => this.now(),
      }),
      repository,
    )
      .catch((caught) => this.deps.logger.error('e2e: the run broke:', (caught as Error)?.message))
      .finally(() => {
        this.busy = null;
      });
    return { status: 'started', done, scenarios: scenarios.map((scenario) => scenario.name) };
  }

  replaceInterrupted(): void {
    const { jobs, version } = this.deps;
    const interrupted = jobs.meta.e2e?.interrupted;
    const completed = completedE2eRecord(jobs.meta.e2e);
    if (
      interrupted &&
      interrupted.repository === this.repository &&
      !(completed?.version === version && completed.finished >= interrupted.interrupted)
    )
      this.start('start');
  }

  async recoverInterrupted(): Promise<void> {
    if (this.busy || this.recovering) throw new Error('E2E controller is busy');
    const { config, forge, jobs, quiesce } = this.deps;
    const { running, ...history } = jobs.meta.e2e ?? {};
    if (!running) return;
    this.recovering = true;
    try {
      if (running.repository !== config.e2e.repository) throw new Error('E2E recovery repository changed');
      if (isDry(config, running.repository)) throw new Error('E2E recovery cannot run in dry-run mode');
      const port = e2eForgeOf(forge);
      if (!port || !quiesce) throw new Error('E2E recovery is unsupported');
      await recoverSuite(port, running, quiesce);
      await this.save({ ...history, interrupted: { ...running, interrupted: this.now() } });
    } finally {
      this.recovering = false;
    }
  }

  private async save(next: E2eLedger): Promise<void> {
    const { jobs } = this.deps;
    await jobs.commitMeta('e2e', () => next, this.now());
  }

  // The run itself: scenario by scenario, a notification for each failure, then the record in the ledger.
  private async execute(
    trigger: 'start' | 'manual',
    forge: E2eForge,
    scenarios: Scenario[],
    ledger: LedgerPort,
    repository: string,
  ): Promise<void> {
    const { config, jobs, version, logger, notifier } = this.deps;
    const started = this.now();
    const { default_branch: defaultBranch } = await forge.getRepository(repository);
    const startTree = await forge.branchTip(repository, defaultBranch);
    if (!startTree) throw new Error('E2E suite default branch does not exist');
    const issues = await suiteIssues(forge, repository);
    const firstTicket = issues.reduce((next, issue) => Math.max(next, issue.number + 1), 1);
    const running = {
      runId: randomUUID(),
      repository,
      version,
      trigger,
      started,
      firstTicket,
      defaultBranch,
      startTree,
      scenario: null,
    };
    await this.save({ ...jobs.meta.e2e, running });
    let results: ScenarioResult[] = [];
    let error: string | null = null;
    try {
      results = await runSuite(
        scenarios,
        {
          runId: running.runId,
          repository,
          forge,
          ledger,
          timeoutMs: config.e2e.timeoutMinutes * 60000,
          pollMs: this.deps.pollMs ?? 30000,
          queueMs: config.e2e.queueMinutes * 60000,
          now: this.deps.now,
          sleep: this.deps.sleep,
          onTicket: (number) => this.deps.exempt?.(repository, number),
          log: (line) => logger.log?.('e2e: ' + line),
        },
        (scenario) => this.save({ ...jobs.meta.e2e, running: { ...running, scenario: scenario.name } }),
      );
    } catch (caught) {
      error = String((caught as Error)?.message || caught).slice(0, 600);
      logger.error('e2e: the suite could not run:', error);
      notifier.notify(
        {
          kind: 'failed',
          subject: '[e2e] the end-to-end suite could not run',
          text: 'The end-to-end suite stopped before its scenarios: ' + error,
        },
        repository,
      );
    }
    const link = config.forgeAccess ? config.forgeAccess.url + '/' + repository : undefined;
    for (const result of results) {
      if (result.inconclusive) {
        logger.log?.('e2e: ' + result.scenario + ' inconclusive: ' + result.reason);
        if (result.cleanup === 'ok') continue;
      }
      if (result.ok && result.cleanup === 'ok') {
        logger.log?.(
          'e2e: ' +
            result.scenario +
            ' ok' +
            (result.cleanup_note ? ' (cleanup: ' + result.cleanup_note + ')' : '') +
            (result.notes ? ' (runs: ' + result.notes + ')' : ''),
        );
        continue;
      }
      // Report failed cleanup independently of a passing or inconclusive verdict.
      if (result.ok || result.inconclusive) {
        const outcome = result.inconclusive ? 'was inconclusive' : 'held';
        logger.error('e2e: ' + result.scenario + ' ' + outcome + ', but the cleanup failed: ' + result.cleanup_reason);
        notifier.notify(
          {
            kind: 'failed',
            link,
            subject: '[e2e] ' + result.scenario + ': cleanup failed',
            text:
              'The end-to-end scenario ' +
              result.scenario +
              ' ' +
              outcome +
              ' on ' +
              repository +
              ' (version ' +
              version +
              '), but its cleanup did not hold: ' +
              result.cleanup_reason +
              ' Look at the test repository.',
          },
          repository,
        );
        continue;
      }
      logger.error(
        'e2e: ' +
          result.scenario +
          ' failed: ' +
          result.reason +
          (result.cleanup_reason ? ' (cleanup: ' + result.cleanup_reason + ')' : ''),
      );
      notifier.notify(
        {
          kind: 'failed',
          link,
          subject: '[e2e] ' + result.scenario + ' failed',
          text:
            'The end-to-end scenario ' +
            result.scenario +
            ' failed on ' +
            repository +
            ' (version ' +
            version +
            ').\n' +
            result.reason +
            (result.cleanup === 'failed'
              ? '\nThe cleanup did not hold: ' + result.cleanup_reason + ' Look at the test repository.'
              : ''),
        },
        repository,
      );
    }
    const record: E2eRecord = { version, trigger, started, finished: this.now(), error, results };
    if (error === null) {
      const { running: _running, ...history } = jobs.meta.e2e ?? {};
      await this.save({ ...history, ...record });
      // A candidate's result outlives the next run of another version, which replaces the last record above; a final needs it (docs/decisions.md).
      if (parseSemVer(version)?.prerelease.length) {
        const row = { version, ok: runIsGreen(record), finished: record.finished };
        await jobs.commitMeta('candidate_e2e', (rows) => recordCandidate(rows ?? [], row), this.now());
      }
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  // Drops the queued runs of an issue of the test repository; without the dispatcher there is nothing queued to drop.
  private async dropQueued(repository: string, issue: number): Promise<number> {
    return this.deps.dropQueued ? this.deps.dropQueued(repository, issue) : 0;
  }

  /**
   * Gauges of the last run, per scenario: the scenario verdict when decided, whether it was inconclusive, and the cleanup verdict.
   */
  gauges(): { name: string; labels: Record<string, string>; value: number }[] {
    const record = completedE2eRecord(this.deps.jobs.meta.e2e);
    if (!this.repository || !record) return [];
    return record.results.flatMap((result) => [
      ...(result.inconclusive
        ? []
        : [{ name: 'forgehands_e2e_scenario_ok', labels: { scenario: result.scenario }, value: result.ok ? 1 : 0 }]),
      {
        name: 'forgehands_e2e_scenario_inconclusive',
        labels: { scenario: result.scenario },
        value: result.inconclusive ? 1 : 0,
      },
      {
        name: 'forgehands_e2e_cleanup_ok',
        labels: { scenario: result.scenario },
        value: result.cleanup === 'ok' ? 1 : 0,
      },
    ]);
  }

  /** The status section (status.json): what the suite is, whether it runs now, and the last run. */
  state(): E2eState | null {
    const { config, jobs, version } = this.deps;
    if (!config.e2e.repository) return null;
    const record = completedE2eRecord(jobs.meta.e2e);
    const interrupted = jobs.meta.e2e?.interrupted;
    const iso = (at: number) => new Date(at).toISOString();
    return {
      repository: config.e2e.repository,
      scenarios: this.scenarios().map((scenario) => scenario.name),
      version,
      running: this.busy ? { trigger: this.busy.trigger, since: iso(this.busy.since) } : null,
      interrupted: interrupted
        ? {
            version: interrupted.version,
            trigger: interrupted.trigger,
            scenario: interrupted.scenario,
            at: iso(interrupted.interrupted),
          }
        : null,
      last: record
        ? {
            version: record.version,
            trigger: record.trigger,
            at: iso(record.finished),
            error: record.error,
            results: record.results.map((result) => ({
              scenario: result.scenario,
              ok: result.inconclusive ? null : result.ok,
              reason: result.reason,
              cleanup: result.cleanup,
              cleanup_reason: result.cleanup_reason,
              cleanup_note: result.cleanup_note ?? null,
              notes: result.notes ?? null,
              failed_step: result.failed_step,
              at: iso(result.finished),
            })),
          }
        : null,
    };
  }
}
