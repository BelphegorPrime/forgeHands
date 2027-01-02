import { isDry } from '../dry.ts';
import { metrics } from '../metrics.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Json, Logger, StalledRecord } from '../types.ts';
import { REVIEW_ESCALATE_LABEL } from '../types.ts';
import { redact } from '../utils/redact.ts';
import { botKey, prKey, ticketKey } from '../utils/keys.ts';
import { agentBranch, isBotPull, issueOfBranch, pullBranch, REVERT_BRANCH } from './bot.ts';
import type { OrphanConflictOutcome } from './branch-refresh.ts';
import { roundsWithin, routeWithin } from './factory-routes.ts';
import { quoteOf } from './handback.ts';
import type { EpicSweepHooks } from './epic-sweep.ts';
import { sweepEpics } from './epic-sweep.ts';
import type { Merger } from './merge.ts';

const FIRST_PASS_MS = 90000;
const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
// At most this many reviews are started per pass; the rest waits for the next one.
const MAX_STARTS = 5;
// The same commit is tried at most once an hour, even when the enqueue answers `deferred` and nothing is in the ledger.
const COOLDOWN_MS = HOUR_MS;
// An approved pull request whose head is not merged is looked at again by Merger.handle this often (the approval safety net, see sweepApproved).
const APPROVAL_RECHECK_MS = 30 * MINUTE_MS;
// A pull request older than this is not swept: it is a forgotten one, not a lost event.
const MAX_AGE_MS = 30 * DAY_MS;
const PULLS_PER_REPOSITORY = 50;
const ACTIVE = new Set(['waiting', 'queued', 'running']);
// When a job ended (or, without an end, when it started or was made): the ticket watchdog counts from here.
const endOf = (job: Job): number => job.finished ?? job.started ?? job.created;

// The runs in a row, newest first, that ended after `since` without a delivery (no comment, no pull request). NEEDS_HUMAN_RUNS compares with this.
function emptyRuns(own: Job[], since: number): number {
  const finished = own
    .filter((job) => (job.status === 'done' || job.status === 'failed') && endOf(job) > since)
    .sort((a, b) => endOf(b) - endOf(a));
  let count = 0;
  for (const job of finished) {
    if (job.delivered_on || job.delivered_pr) break;
    count += 1;
  }
  return count;
}

// The last error of a run for the status list and the comment: its first line, redacted and at most 200 characters, or a fixed text.
function errorOf(job: Job): string {
  const first = Array.from(
    redact(
      String(job.error ?? '')
        .split('\n')[0]
        .trim(),
    ),
  )
    .slice(0, 200)
    .join('');
  return first || 'no error was recorded';
}
// The first lines of a verdict quoted in a stuck comment: enough to show what the reviewer said, not the whole review.
const QUOTED_LINES = 3;
// The ticket watchdog reads the issue of at most this many stalled candidates per pass (one forge call each).
const STALL_MAX_READS = 20;

// The line the restarted run of a stalled ticket is given (its message, after the ticket's text). Empty for any other run.
export function stallLine(event: ForgeEvent): string {
  return event.stall_retry
    ? '\n\nYour last run on this ticket ended without a pull request, without a comment and with the ticket still open, so nothing was delivered. ' +
        'This is a fresh run: deliver this time, by pushing the branch ' +
        agentBranch(event.issue.number) +
        ' and opening its pull request, or by closing the ticket when it is done.'
    : '';
}

// What the stuck-PR watchdog needs from the dispatcher: the way to hand a pull request to a human (markForHuman), and the rounds the ledger counts.
export interface StuckHooks {
  // The label function puts NEEDS_HUMAN_LABEL on the ticket in place of BLOCKED_LABEL (see handOver's `label`).
  block: (
    event: ForgeEvent,
    text: string,
    why: string,
    label?: (target: { repository: string; number: number }) => Promise<void>,
  ) => Promise<void>;
  // The follow-up rounds the ledger counts for the event's pull request (its ticket, or its own key for a bot or revert pull request).
  rounds: (event: ForgeEvent) => number;
  recoverOrphanConflict?: (repository: string, pr: Json) => Promise<OrphanConflictOutcome>;
}

// The reconciler of REVIEW_SWEEP_MINUTES. A review is started by a green commit (webhook) or by a finished round; when an event is lost or
// deferred, or a round ends without a commit, the head of an agent or bot pull request can stay unreviewed for ever. Every pass reads the open
// pull requests of each allowed repository and starts the review of a head that has none in the ledger, when its CI is green (or the repository
// has no CI). It starts the review through the same enqueue path as the webhook, so the job key dedupes against a late event.
// The same pass is the stuck-PR watchdog (STUCK_PR_MINUTES, see watchStuck): an agent pull request that nothing moves on from is blocked for a human.
export class ReviewSweep {
  config: DirectConfig;
  jobs: JobLedger;
  forge: Forge;
  merger: Merger;
  enqueue: (event: ForgeEvent) => Promise<{ status: string }>;
  logger: Logger;
  now: () => number;
  hooks: StuckHooks;
  epics: EpicSweepHooks;
  running: Promise<number> | null = null;
  cooldown = new Map<string, number>(); // repository#pr@sha -> until when it is not tried again
  stallCursor = new Map<string, number>(); // repository -> where the next ticket watchdog pass starts its reads (see watchStalled)
  approvalCooldown = new Map<string, number>(); // repository#pr@sha -> until when the approval is not handed to the merger again
  timer: NodeJS.Timeout | undefined;
  firstTimer: NodeJS.Timeout | undefined;
  private orphanLedgerDirty = false;

  constructor(
    config: DirectConfig,
    jobs: JobLedger,
    forge: Forge,
    merger: Merger,
    enqueue: (event: ForgeEvent) => Promise<{ status: string }>,
    logger: Logger,
    now: () => number = Date.now,
    hooks: StuckHooks = { block: async () => {}, rounds: () => 0 },
    epics: EpicSweepHooks = { startReview: async () => false },
  ) {
    this.config = config;
    this.jobs = jobs;
    this.forge = forge;
    this.merger = merger;
    this.enqueue = enqueue;
    this.logger = logger;
    this.now = now;
    this.hooks = hooks;
    this.epics = epics;
  }

  // Needs the forge (FORGEJO_URL and FORGEJO_TOKEN) and a route of kind ci_success: without them a review has no way to start.
  get enabled(): boolean {
    return (
      this.config.reviewSweepMinutes > 0 &&
      this.config.forgeAccess !== null &&
      [...this.config.routes.values()].some((route) => route.kind === 'ci_success')
    );
  }

  start(): void {
    if (!this.enabled) return;
    this.firstTimer = setTimeout(() => {
      void this.run();
    }, FIRST_PASS_MS);
    this.firstTimer.unref?.();
    this.timer = setInterval(() => {
      void this.run();
    }, this.config.reviewSweepMinutes * 60000);
    this.timer.unref?.();
  }

  stop(): void {
    clearTimeout(this.firstTimer);
    clearInterval(this.timer);
  }

  // One pass at a time; a call during a pass gets that pass. Never rejects: an error is logged and ends the pass.
  run(): Promise<number> {
    if (!this.enabled) return Promise.resolve(0);
    if (!this.running) {
      this.running = this.pass()
        .catch((error) => {
          this.logger.error('review sweep failed:', error.message);
          return 0;
        })
        .finally(() => {
          this.running = null;
        });
    }
    return this.running;
  }

  // The reviews started by this pass (and the watchdog's blocks are counted in the stuck records, not in the return value).
  async pass(): Promise<number> {
    const now = this.now();
    for (const [key, until] of [...this.cooldown]) if (until <= now) this.cooldown.delete(key);
    for (const [key, until] of [...this.approvalCooldown]) if (until <= now) this.approvalCooldown.delete(key);
    const label = [...this.config.routes].find(([, route]) => route.kind === 'ci_success')?.[0];
    if (!label) return 0;
    let starts = 0;
    let orphanActions = 0;
    for (const repository of this.config.allowedRepos) {
      if (isDry(this.config, repository)) continue; // a dry run starts nothing, and blocks nothing
      let pulls: Json[];
      try {
        pulls = await this.forge.listPulls(repository, { state: 'open', limit: PULLS_PER_REPOSITORY });
      } catch (error) {
        this.logger.error('review sweep: could not list the open pull requests of ' + repository + ':', error.message);
        continue;
      }
      if (!Array.isArray(pulls)) continue;
      const ordinary = [];
      for (const pr of pulls) {
        if (!this.isOrphanLane(repository, pr)) {
          ordinary.push(pr);
          continue;
        }
        if (orphanActions >= MAX_STARTS) continue;
        const action = await this.recoverOrphan(repository, pr, label, starts < MAX_STARTS);
        if (!action) continue;
        orphanActions++;
        if (action === 'review') starts++;
      }
      if (this.config.stuckPrMinutes) await this.watchStuck(repository, ordinary, now);
      if (this.config.ticketStallMinutes) await this.watchStalled(repository, pulls, now);
      await this.sweepEpicReviews(repository, now);
      await this.sweepApproved(repository, ordinary, now);
      for (const pr of ordinary) {
        if (starts >= MAX_STARTS) break;
        const candidate = this.candidate(repository, pr);
        if (!candidate) continue;
        const sha = String(pr.head.sha).toLowerCase();
        const key = repository + '#' + pr.number + '@' + sha;
        if ((this.cooldown.get(key) || 0) > now) continue;
        if (this.busy(repository, pr.number, candidate, sha)) continue;
        let state: 'green' | 'no_ci' | false;
        try {
          state = await this.merger.ciGreen(repository, sha);
        } catch (error) {
          this.logger.error(
            'review sweep: could not read the status of ' +
              sha.slice(0, 7) +
              ' (' +
              repository +
              '#' +
              pr.number +
              '):',
            error.message,
          );
          continue;
        }
        if (!state) continue; // pending, failed or not reported: the CI events own that commit
        this.cooldown.set(key, now + COOLDOWN_MS);
        try {
          const result = await this.enqueue(this.eventOf(repository, pr, candidate, sha, label, state));
          if (result.status === 'queued' || result.status === 'deferred') {
            starts += 1;
            metrics.inc('forgehands_review_sweep_starts_total');
            this.logger.error(
              repository + '#' + pr.number + ': head ' + sha.slice(0, 7) + ' has no review, starting it',
            );
          }
        } catch (error) {
          this.logger.error(
            'review sweep: could not start the review of ' + repository + '#' + pr.number + ':',
            error.message,
          );
        }
      }
    }
    if (this.orphanLedgerDirty) {
      try {
        await this.jobs.persist(now);
        this.orphanLedgerDirty = false;
      } catch {
        this.logger.error('Orphan recovery: could not persist handled heads');
      }
    }
    return starts;
  }

  // Even an orphan that is not ready must stay out of the ordinary review and stuck-watchdog lanes.
  private isOrphanLane(repository: string, pr: Json): boolean {
    if (!this.hooks.recoverOrphanConflict || issueOfBranch(pullBranch(pr)) === null) return false;
    const owner = pr.head?.repo?.full_name;
    if (typeof owner === 'string' && owner.toLowerCase() !== repository.toLowerCase()) return false;
    if (!Array.isArray(pr.labels)) return true;
    const names = pr.labels.map((label: Json) => label?.name);
    return !names.some(
      (name: string) =>
        this.config.routes.has(name) ||
        [
          this.config.approvedLabel,
          this.config.changesLabel,
          this.config.blockedLabel,
          this.config.holdLabel,
          REVIEW_ESCALATE_LABEL,
        ].includes(name),
    );
  }

  private async recoverOrphan(repository: string, listed: Json, label: string, canStart: boolean) {
    const candidate = this.candidate(repository, listed);
    const sha = typeof listed.head?.sha === 'string' ? listed.head.sha.toLowerCase() : '';
    if (
      !candidate ||
      candidate.bot ||
      !Number.isSafeInteger(candidate.issue) ||
      candidate.issue <= 0 ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ||
      !Array.isArray(listed.labels) ||
      listed.head?.repo?.full_name?.toLowerCase() !== repository.toLowerCase()
    )
      return;
    const key = prKey(repository, listed.number);
    const issueKey = ticketKey(repository, candidate.issue);
    if (
      this.jobs.orphanHeads.get(key) === sha ||
      this.jobs.holds.has(prKey(repository, listed.number)) ||
      this.activeOn(repository, listed.number, issueKey)
    )
      return;
    const acknowledge = (action: 'review' | 'changes' | 'conflict' | 'branch_update' | 'handover') => {
      this.jobs.orphanHeads.set(key, sha);
      this.orphanLedgerDirty = true;
      metrics.inc('forgehands_orphan_sweep_actions_total', { action });
      return action;
    };
    const exact = async () => {
      const current = await this.forge.getPull(repository, listed.number);
      if (
        current?.number !== listed.number ||
        current.head?.sha?.toLowerCase() !== sha ||
        current.head.ref !== listed.head.ref ||
        current.head.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
        !Array.isArray(current.labels) ||
        !this.isOrphanLane(repository, current) ||
        this.isDraft(current) ||
        current.state !== 'open' ||
        current.merged ||
        this.jobs.reviewRounds.get(key)?.escalation ||
        this.jobs.holds.has(prKey(repository, listed.number)) ||
        this.activeOn(repository, listed.number, issueKey)
      )
        return null;
      return current;
    };
    try {
      const conflict = await this.hooks.recoverOrphanConflict!(repository, listed);
      if (conflict === 'deferred') return;
      if (conflict !== 'none') return acknowledge(conflict);
      const review = await this.merger.reviewOf(repository, listed.number, sha, true, true);
      if (review.ok) return;
      if (review.reason === 'not_ok' || review.reason === 'changes_requested') {
        if (review.evidence?.head !== sha || !this.config.routes.has(this.config.changesLabel) || !(await exact()))
          return;
        const changes = await this.forge.findOrCreateLabel(repository, this.config.changesLabel, '#d4c5f9');
        if (changes?.name !== this.config.changesLabel || !(await exact())) return;
        await this.forge.addLabels(repository, listed.number, [changes], 'pull');
        return acknowledge('changes');
      }
      if (
        review.reason !== 'none' ||
        !canStart ||
        this.busy(repository, listed.number, candidate, sha) ||
        (await this.merger.ciGreen(repository, sha)) !== 'green'
      )
        return;
      const current = await exact();
      if (!current) return;
      const result = await this.enqueue(this.eventOf(repository, listed, candidate, sha, label, 'green'));
      // A deferred review is still the start of this head, as in the ordinary sweep: the queue owns it now.
      if (result.status === 'queued' || result.status === 'deferred') {
        metrics.inc('forgehands_review_sweep_starts_total');
        return acknowledge('review');
      }
    } catch {
      this.logger.error('Orphan recovery: could not verify or complete a guarded action');
    }
  }

  // The epic sweep (see epic-sweep.ts): the epic review of an epic whose sub-issues are all closed and that had no review since, once per head.
  // The ledger is saved when it changed; a failed save is logged (the next pass saves again).
  async sweepEpicReviews(repository: string, now: number): Promise<void> {
    try {
      const changed = await sweepEpics(
        { config: this.config, jobs: this.jobs, forge: this.forge, logger: this.logger, now, hooks: this.epics },
        repository,
      );
      if (changed) await this.jobs.persist(now);
    } catch (error) {
      this.logger.error('epic sweep failed for ' + repository + ':', (error as Error).message);
    }
  }

  // Is this an agent pull request (ai/issue-<n>, in the repository itself), a revert pull request, or a bot pull request the config lets through?
  // Labels that already say something (approved, changes, blocked, hold), a draft, a head from a fork, or a pull request too old: no.
  candidate(repository: string, pr: Json): { issue: number; bot: boolean } | null {
    if (
      !pr ||
      pr.state !== 'open' ||
      pr.merged ||
      this.isDraft(pr) ||
      typeof pr.head?.sha !== 'string' ||
      !/^[0-9a-f]{40,64}$/i.test(pr.head.sha)
    )
      return null;
    if (!Number.isSafeInteger(pr.number) || pr.number <= 0) return null;
    const ref = pullBranch(pr);
    if (
      typeof pr.head?.repo?.full_name === 'string' &&
      pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase()
    )
      return null;
    if (this.jobs.reviewRounds.get(prKey(repository, pr.number))?.escalation) return null;
    const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((label: Json) => label?.name);
    if (
      [
        this.config.approvedLabel,
        this.config.changesLabel,
        this.config.blockedLabel,
        this.config.holdLabel,
        REVIEW_ESCALATE_LABEL,
      ].some((name) => labels.includes(name))
    )
      return null;
    const created = Date.parse(pr.created_at || '');
    if (!Number.isFinite(created) || this.now() - created > MAX_AGE_MS) return null;
    const agent = issueOfBranch(ref);
    if (agent !== null) return { issue: agent, bot: false };
    const bots = {
      authors: this.config.botAuthors,
      prefixes: this.config.botBranchPrefixes,
      repos: this.config.botRepos,
    };
    if (REVERT_BRANCH.test(ref) || isBotPull(bots, pr, repository)) return { issue: pr.number, bot: true };
    return null;
  }

  // A draft in the sense of the forge's own mark. Forgejo's `draft` follows a `WIP:` title, and every agent pull request keeps its WIP title until
  // it is merged (merge.ts strips it then). So a draft with a WIP title is the normal state of an agent pull request, and is watched and swept;
  // a draft by the author (no WIP marker) is left alone.
  isDraft(pr: Json): boolean {
    return pr.draft === true && !this.forge.isWip(String(pr.title || ''));
  }

  // Forgejo reports `mergeable: false` for a pull request titled with the WIP marker, whatever its branch (dispatch.ts and merge.ts know this too).
  // So a conflict is only one when the title is clean. The draft needs no test of its own here: a draft without the marker is skipped before this.
  conflicts(pr: Json): boolean {
    return pr.mergeable === false && !this.forge.isWip(String(pr.title || ''));
  }

  // Busy: a job of this pull request (or of its issue) is waiting, queued or running; or the head already has a review or a security review in the
  // ledger, whatever its state (a failed one is the retry logic's business, not the sweep's).
  busy(repository: string, number: number, candidate: { issue: number; bot: boolean }, sha: string): boolean {
    const name = repository.toLowerCase();
    // A bot or revert pull request has no ticket: its ledger key is "repo!pr<n>", an agent's is "repo#<issue>".
    const issueKey = candidate.bot ? botKey(name, number) : ticketKey(name, candidate.issue);
    if (this.activeOn(repository, number, issueKey)) return true;
    return this.jobs.list().some((job: Job) => {
      const onPull =
        job.event?.repository?.full_name?.toLowerCase() === name && job.event?.pull_request?.number === number;
      if (!onPull || job.event.ci?.commit_sha?.toLowerCase() !== sha) return false;
      const kind = this.config.routes.get(job.label)?.kind;
      return kind === 'ci_success' || kind === 'sensitive_review';
    });
  }

  // A job waiting, queued or running on this pull request or on its ticket (`issueKey`: "repo#<issue>" or "repo!pr<n>").
  activeOn(repository: string, number: number, issueKey: string): boolean {
    const name = repository.toLowerCase();
    return this.jobs.list().some((job: Job) => {
      const onPull =
        job.event?.repository?.full_name?.toLowerCase() === name && job.event?.pull_request?.number === number;
      return ACTIVE.has(job.status) && (onPull || job.key.split(':')[0] === issueKey);
    });
  }

  // STUCK_PR_MINUTES: the watchdog over the open agent pull requests of a repository (ai/issue-<n>), run in each pass. It blocks one that nothing
  // moves on from, once per head and reason: (a) the follow-up rounds are used up (MAX_ROUNDS), or (b) the latest verdict on the head says NOT OK
  // and nothing is queued or running for the issue, for STUCK_PR_MINUTES. Both need a verdict on the head: a pull request waiting for its CI or its
  // first review is left alone. Blocking is the dispatcher's markForHuman (the comment, BLOCKED_LABEL, the notification). A pull request that
  // carries BLOCKED_LABEL is recorded (the status page marks the tickets that wait behind it); when the label comes off, it is eligible again after
  // the same grace, and a new head starts its own grace. Records of pull requests that are no longer open are dropped.
  async watchStuck(repository: string, pulls: Json[], now: number): Promise<void> {
    let changed = false;
    const open = new Set<number>();
    for (const pr of pulls) {
      open.add(pr?.number);
      try {
        if (await this.watchOne(repository, pr, now)) changed = true;
      } catch (error) {
        this.logger.error('stuck watchdog: could not look at ' + repository + '#' + pr?.number + ':', error.message);
      }
    }
    for (const [key, record] of [...this.jobs.stuck]) {
      if (record.repository.toLowerCase() !== repository.toLowerCase() || open.has(record.number)) continue;
      try {
        const pr = await this.forge.getPull(repository, record.number);
        if (pr && pr.state === 'open' && !pr.merged) continue;
      } catch (error) {
        // A pull request the forge cannot read stays on record; a 404 means it is gone.
        if (!/HTTP 404\b/.test(error.message)) continue;
      }
      this.jobs.stuck.delete(key);
      changed = true;
    }
    if (changed) {
      try {
        await this.jobs.persist(now);
      } catch (error) {
        this.logger.error('stuck watchdog: could not save the ledger:', error.message);
      }
    }
  }

  // TICKET_STALL_MINUTES: the ticket watchdog, run in each pass after watchStuck. An open ticket on an issue route (not an epic, not a planner ticket)
  // whose last ForgeHands run ended (done or failed) at least that long ago is stalled when no open agent pull request from ai/issue-<n> exists,
  // no run of it waits, is queued or runs, and it carries none of BLOCKED_LABEL, HOLD_LABEL or NEEDS_HUMAN_LABEL. A stalled ticket is started once
  // more (on the escalate_to of its route when there is one, else on its own route, with the stallLine). The runs that ended in a row without a
  // delivery are counted (emptyRuns); at NEEDS_HUMAN_RUNS the ticket gets NEEDS_HUMAN_LABEL, one comment, and no more runs: the only automatic human
  // block for a worker ticket. BLOCKED_LABEL and HOLD_LABEL set by hand are never removed or replaced here. One record per ticket (StalledRecord);
  // it goes when the ticket is no longer stalled (a closed ticket, a label). Returns the number of tickets acted on.
  async watchStalled(repository: string, pulls: Json[], now: number): Promise<number> {
    const name = repository.toLowerCase();
    const minutes = this.config.ticketStallMinutes;
    if (!minutes) return 0;
    const agent = new Set<number>();
    for (const pr of pulls) {
      const ticket = issueOfBranch(pullBranch(pr));
      if (ticket !== null && pr?.state === 'open' && !pr.merged) agent.add(ticket);
    }
    // The runs of each ticket of this repository (a dependency bot's or a pull request's run has no ticket of its own).
    const runs = new Map<number, Job[]>();
    for (const job of this.jobs.list()) {
      if (job.event?.repository?.full_name?.toLowerCase() !== name || job.event.pull_request || job.event.bot) continue;
      const number = job.event.issue?.number;
      if (!Number.isSafeInteger(number)) continue;
      runs.set(number, [...(runs.get(number) ?? []), job]);
    }
    const numbers = new Set([
      ...runs.keys(),
      ...[...this.jobs.stalled.values()]
        .filter((record) => record.repository.toLowerCase() === name)
        .map((record) => record.issue),
    ]);
    const needsLabel = this.config.needsHumanLabel;
    let acted = 0;
    let dirty = false;
    // The cheap decisions come first (no forge read): what still needs a read is a candidate, and the candidates are read oldest finished run first.
    const candidates: { number: number; key: string; record: StalledRecord | undefined; own: Job[]; last: Job }[] = [];
    for (const number of [...numbers].sort((a, b) => a - b)) {
      const key = ticketKey(name, number);
      const record = this.jobs.stalled.get(key);
      const own = runs.get(number) ?? [];
      // A ticket that waits for an open operator ticket (OPERATOR_LABEL, see agent/operator.ts) is not stalled: a person has to do the operator's
      // part first, and the ticket starts when that is closed. Its record, if any, goes.
      if (
        own.some((job) =>
          (job.waiting_for ?? []).some((waited) => this.jobs.operatorTickets.has(ticketKey(name, waited))),
        )
      ) {
        if (record) {
          this.jobs.stalled.delete(key);
          acted += 1;
        }
        continue;
      }
      // A run that waits, is queued or runs: the ticket moves on (its record, if any, stays).
      if (own.some((job) => ACTIVE.has(job.status))) continue;
      const last = own.reduce<Job | null>(
        (newest, job) => (!newest || endOf(job) > endOf(newest) ? job : newest),
        null,
      );
      if (agent.has(number)) {
        // An open agent pull request: the newest finished run produced it, so it does not count as a run without a delivery.
        if (last && (last.status === 'done' || last.status === 'failed') && !last.delivered_pr) {
          last.delivered_pr = number;
          dirty = true;
        }
        // The record goes, except for a ticket that carries NEEDS_HUMAN_LABEL: that one stays until the human takes the label off.
        if (record && !record.human) {
          this.jobs.stalled.delete(key);
          acted += 1;
        }
        continue;
      }
      if (!last || (last.status !== 'done' && last.status !== 'failed')) {
        if (!last && record) this.jobs.stalled.delete(key);
        continue;
      }
      // The ledger knows the ticket as closed (every job marked archived_view, see JobStore.markClosed) or deleted in the forge: it is not read at all.
      if (own.every((job) => job.archived_view) || this.jobs.isDeletedInForge(key)) {
        if (record) {
          this.jobs.stalled.delete(key);
          acted += 1;
        }
        continue;
      }
      // Without a record only a restart can come of a read, and a run that ended less than the stall time ago is not stalled yet.
      if (!record && now - endOf(last) < minutes * MINUTE_MS) continue;
      candidates.push({ number, key, record, own, last });
    }
    // A pass reads at most STALL_MAX_READS open tickets. The pass starts where the last one stopped (a cursor per repository), so that every
    // candidate is reached within a bounded number of passes, however many there are.
    candidates.sort((a, b) => endOf(a.last) - endOf(b.last));
    const start = candidates.length ? (this.stallCursor.get(name) ?? 0) % candidates.length : 0;
    const order = [...candidates.slice(start), ...candidates.slice(0, start)];
    let reads = 0;
    let visited = 0;
    for (const { number, key, record, own, last } of order) {
      if (reads >= STALL_MAX_READS) break;
      visited += 1;
      let issue: Json | null;
      try {
        issue = await this.forge.getIssue(repository, number);
      } catch (error) {
        reads += 1;
        this.logger.error('ticket watchdog: could not read ' + repository + '#' + number + ':', error.message);
        continue;
      }
      if (!issue || issue.state !== 'open') {
        // Closed in the forge: the ledger marks the jobs of the ticket closed, so no later pass reads it again. A closed read does not use up the
        // reads of the pass (it happens once per ticket).
        if (issue?.state === 'closed' && this.jobs.markClosed(own[0].key.split(':')[0])) dirty = true;
        else reads += 1;
        if (record) {
          this.jobs.stalled.delete(key);
          acted += 1;
        }
        continue;
      }
      reads += 1;
      const labels: string[] = (issue.labels || []).map((label: Json) => label?.name);
      if (labels.some((label) => this.config.epicLabels.has(label) || label === this.config.splitLabel)) continue; // epics and planner tickets: the epic-gap path
      // The human took NEEDS_HUMAN_LABEL off: the count starts again from now, and the ticket is started once more.
      if (record?.human && !labels.includes(needsLabel)) {
        this.jobs.stalled.set(key, {
          repository: name,
          issue: number,
          run: '',
          restarts: 0,
          human: false,
          at: now,
          since: now,
        });
        dirty = true;
      }
      const current = this.jobs.stalled.get(key);
      if (
        labels.includes(this.config.blockedLabel) ||
        labels.includes(this.config.holdLabel) ||
        labels.includes(needsLabel)
      )
        continue;
      const route = this.config.routes.get(last.label);
      if (route?.kind !== 'issue' || this.config.epicLabels.has(last.label) || last.label === this.config.splitLabel)
        continue;
      if (current?.run === last.id) continue; // acted on this run already
      if (now - endOf(last) < minutes * MINUTE_MS) continue;
      const since = current?.since ?? 0;
      const count = emptyRuns(own, since);
      const threshold = this.config.needsHumanRuns;
      if (threshold > 0 && count >= threshold) {
        // NEEDS_HUMAN_RUNS reached: the one automatic human block of a worker ticket. The comment quotes the last error as data.
        const title = typeof issue.title === 'string' ? issue.title.slice(0, 200) : undefined;
        const url = typeof issue.html_url === 'string' ? issue.html_url : undefined;
        const error = errorOf(last);
        metrics.inc('forgehands_stalled_ticket_actions_total', { action: 'human' });
        this.logger.error(
          repository +
            '#' +
            number +
            ': ' +
            count +
            ' runs in a row ended without a delivery (' +
            last.id +
            '), ' +
            this.config.needsHumanLabel +
            ' is set',
        );
        this.jobs.stalled.set(key, {
          repository: name,
          issue: number,
          run: last.id,
          restarts: current?.restarts ?? 0,
          human: true,
          at: now,
          since,
          count,
          error,
          title,
          url,
        });
        acted += 1;
        dirty = true;
        await this.hooks.block(
          this.ticketEvent(last.event),
          this.needsHumanText(number, count, error),
          'stalled_ticket',
          async (target) => {
            const label = await this.forge.findOrCreateLabel(target.repository, needsLabel, '#b60205');
            await this.forge.addLabels(target.repository, target.number, [label], 'issue');
          },
        );
        continue;
      }
      if (threshold === 0 && current) {
        // NEEDS_HUMAN_RUNS is off: the ticket was started once more already, and nothing more starts for it.
        this.jobs.stalled.set(key, { ...current, run: last.id });
        dirty = true;
        continue;
      }
      // Below the threshold: start it once more, on the escalate_to of its route when there is one, else on its own route.
      const escalateTo = routeWithin(this.config, name, route).escalateTo;
      const target = escalateTo && this.config.routes.has(escalateTo) ? escalateTo : last.label;
      let status = 'failed';
      try {
        status = (await this.enqueue(this.stallEvent(last.event, target))).status;
      } catch (error) {
        this.logger.error(
          'ticket watchdog: could not start ' + repository + '#' + number + ' once more:',
          error.message,
        );
      }
      const restarted = status === 'queued' || status === 'waiting' || status === 'deferred';
      if (!restarted) continue; // not started: nothing is recorded, so the next pass tries again
      metrics.inc('forgehands_stalled_ticket_actions_total', { action: 'restart' });
      this.logger.error(
        repository +
          '#' +
          number +
          ': stalled (its last run ' +
          last.id +
          ' ended without a delivery), started once more on ' +
          target,
      );
      this.jobs.stalled.set(key, {
        repository: name,
        issue: number,
        run: last.id,
        restarts: (current?.restarts ?? 0) + 1,
        human: false,
        at: now,
        since: current?.since,
      });
      acted += 1;
    }
    if (candidates.length) this.stallCursor.set(name, (start + visited) % candidates.length);
    if (acted || dirty) {
      try {
        await this.jobs.persist(now);
      } catch (error) {
        this.logger.error('ticket watchdog: could not save the ledger:', error.message);
      }
    }
    return acted;
  }

  // The event a restart is enqueued with: the ticket of the last run, on the label to start with, marked as a stall retry.
  stallEvent(base: ForgeEvent, label: string): ForgeEvent {
    return {
      ...base,
      label,
      label_event: false,
      previous_labels: undefined,
      ci: undefined,
      comment: undefined,
      stall_retry: true,
    } as ForgeEvent;
  }

  // The ticket of a run as the human notice needs it (markForHuman reads the repository and the issue).
  ticketEvent(base: ForgeEvent): ForgeEvent {
    return {
      ...base,
      label: undefined,
      label_event: undefined,
      ci: undefined,
      pull_request: undefined,
      bot: undefined,
    } as ForgeEvent;
  }

  // The words of the comment that puts a ticket on NEEDS_HUMAN_LABEL (the mention is added by handOver). The last error is quoted as data.
  needsHumanText(number: number, count: number, error: string): string {
    return (
      'ForgeHands: issue #' +
      number +
      ' needs a human: its last ' +
      count +
      ' runs in a row ended without a pull request and without a comment, and the ticket is still open. ForgeHands starts no more runs for it. The last error, quoted as data:\n' +
      quoteOf(error) +
      '\nRemoving ' +
      this.config.needsHumanLabel +
      ' lets ForgeHands count again from now and start the ticket once more.'
    );
  }

  // One pull request of the watchdog. Returns true when the ledger's stuck records changed. An agent pull request (ai/issue-<n>) has its ticket
  // n; a revert pull request (ai/revert-<n>, see REVERT_BRANCH) has the ticket of the original pull request from the revert ledger, or none (0).
  async watchOne(repository: string, pr: Json, now: number): Promise<boolean> {
    if (!pr || pr.state !== 'open' || pr.merged || this.isDraft(pr)) return false;
    const branch = pullBranch(pr);
    const agent = issueOfBranch(branch);
    if (agent === null && !REVERT_BRANCH.test(branch)) return false;
    if (!Number.isSafeInteger(pr.number) || pr.number <= 0) return false;
    if (typeof pr.head?.sha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(pr.head.sha)) return false;
    if (
      typeof pr.head?.repo?.full_name === 'string' &&
      pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase()
    )
      return false;
    const created = Date.parse(pr.created_at || '');
    if (!Number.isFinite(created) || now - created > MAX_AGE_MS) return false;
    const names = (Array.isArray(pr.labels) ? pr.labels : []).map((label: Json) => label?.name);
    if (names.includes(REVIEW_ESCALATE_LABEL) || this.jobs.reviewRounds.get(prKey(repository, pr.number))?.escalation)
      return false;
    // An approval or a hold is somebody's decision (the merger's, or the operator's): the watchdog keeps out of it.
    if ([this.config.approvedLabel, this.config.holdLabel].some((name) => names.includes(name))) return false;
    const issue = agent !== null ? agent : (this.revertTicket(repository, pr.number) ?? 0);
    const event = this.stuckEvent(repository, pr, issue, agent === null);
    const sha = pr.head.sha.toLowerCase();
    const key = prKey(repository, pr.number);
    let record = this.jobs.stuck.get(key);
    let changed = false;
    if (names.includes(this.config.blockedLabel)) {
      if (record?.blocked) return false;
      // Blocked by somebody else (a human, or rounds that ran out before this watchdog): the record only tells the tickets that wait behind it.
      this.jobs.stuck.set(key, {
        repository,
        issue,
        number: pr.number,
        sha,
        why: 'label',
        blocked: true,
        eligible_at: now,
        blocked_at: now,
      });
      return true;
    }
    if (record?.blocked) {
      // The label came off (a human took it off): eligible again, after the grace counted from now.
      record.blocked = false;
      record.eligible_at = now + this.config.stuckPrMinutes * MINUTE_MS;
      changed = true;
    }
    const reason = await this.stuckReason(repository, pr, event, sha);
    if (!reason) {
      if (record) this.jobs.stuck.delete(key);
      return changed || !!record;
    }
    // A new head or another reason starts a new record; its grace counts from now, except for rounds used up on a pull request never seen before.
    if (!record || record.sha !== sha || record.why !== reason) {
      record = {
        repository,
        issue,
        number: pr.number,
        sha,
        why: reason,
        blocked: false,
        eligible_at: !record && reason === 'stuck_rounds' ? now : now + this.config.stuckPrMinutes * MINUTE_MS,
        blocked_at: null,
      };
      this.jobs.stuck.set(key, record);
      changed = true;
    }
    if (now < record.eligible_at) return changed;
    record.blocked = true;
    record.blocked_at = now;
    metrics.inc('forgehands_stuck_pr_blocks_total', { reason });
    this.logger.error(
      repository +
        '#' +
        pr.number +
        ': stuck (' +
        reason +
        ') at head ' +
        sha.slice(0, 7) +
        ', blocking it for a human',
    );
    await this.hooks.block(event, await this.stuckText(repository, pr, event, sha, reason), reason);
    return true;
  }

  // The ticket (issue number) of a revert pull request, from the revert ledger; null when the ledger has no record of it.
  revertTicket(repository: string, number: number): number | null {
    const name = repository.toLowerCase();
    const record = this.jobs.reverts.find(
      (entry) => entry.repository.toLowerCase() === name && entry.number === number,
    );
    return record && Number.isSafeInteger(record.issue) && record.issue > 0 ? record.issue : null;
  }

  // Why the pull request is stuck now, or null. A run queued, waiting or running on it (or on its ticket) says it moves on. Otherwise, in this order:
  // (a) the rounds are used up and the latest verdict on the head is not OK (`stuck_rounds`); (b) Forgejo reports a merge conflict with the default
  // branch and no conflict round is on its way (`stuck_conflict`, never for a WIP title: see `conflicts`); (c) the latest verdict says NOT OK or asks for changes (`stuck_verdict`).
  // No verdict and no conflict says nothing was decided, so the pull request is left alone. An approval that is not merged yet is the merger's business.
  async stuckReason(
    repository: string,
    pr: Json,
    event: ForgeEvent,
    sha: string,
  ): Promise<'stuck_rounds' | 'stuck_verdict' | 'stuck_conflict' | null> {
    const name = repository.toLowerCase();
    const issueKey = event.bot ? botKey(name, pr.number) : ticketKey(name, event.issue.number);
    if (this.activeOn(repository, pr.number, issueKey)) return null;
    const verdict = await this.merger.reviewOf(repository, pr.number, sha);
    const decided = !verdict.ok && !!verdict.reason && verdict.reason !== 'none';
    if (decided && this.hooks.rounds(event) >= roundsWithin(this.config, repository, this.config.maxRounds))
      return 'stuck_rounds';
    if (this.conflicts(pr)) return 'stuck_conflict';
    return decided && (verdict.reason === 'not_ok' || verdict.reason === 'changes_requested') ? 'stuck_verdict' : null;
  }

  // The words of the comment: the reason, and the first lines of the last verdict on the head (quoted). The mention is added by markForHuman.
  async stuckText(repository: string, pr: Json, event: ForgeEvent, sha: string, reason: string): Promise<string> {
    const short = sha.slice(0, 8);
    const minutes = this.config.stuckPrMinutes;
    // The ticket of the pull request: an agent's issue, a revert's original ticket, or none (0).
    const issue = event.issue.number;
    const subject = issue ? 'issue #' + issue : 'this pull request';
    const rounds = this.hooks.rounds(event);
    const why =
      reason === 'stuck_rounds'
        ? 'the follow-up rounds for ' +
          subject +
          ' are used up (' +
          rounds +
          '/' +
          roundsWithin(this.config, repository, this.config.maxRounds) +
          ') and commit ' +
          short +
          ' has a review that does not approve it'
        : reason === 'stuck_conflict'
          ? 'commit ' +
            short +
            ' conflicts with ' +
            (event.repository.default_branch || 'the default branch') +
            ' (Forgejo says it is not mergeable), and no run is queued or running on it'
          : 'the latest review of commit ' +
            short +
            ' says NOT OK, no run is queued or running for ' +
            subject +
            ', and nothing has changed for ' +
            minutes +
            ' minutes';
    let quote = '';
    try {
      const lines = await this.merger.verdictLines(repository, pr.number, sha);
      if (lines.length)
        quote =
          'The last verdict starts:\n' +
          lines
            .slice(0, QUOTED_LINES)
            .map((line) => '> ' + line)
            .join('\n') +
          '\n';
    } catch (error) {
      this.logger.error(
        'stuck watchdog: could not read the verdict of ' + repository + '#' + pr.number + ':',
        error.message,
      );
    }
    return (
      'ForgeHands: this pull request is stuck: ' +
      why +
      '.\n' +
      quote +
      'A human has to look at it. Pushing a commit, or removing ' +
      this.config.blockedLabel +
      ', lets ForgeHands look at it again.'
    );
  }

  // The approval safety net: an open pull request that carries the approval label, whose head has an OK verdict and green CI and is not merged, is
  // handed to Merger.handle once per head and APPROVAL_RECHECK_MS. A lost or early webhook cannot strand it. Never merged here: a blocked or
  // held pull request (BLOCKED_LABEL, HOLD_LABEL, a two-key hold in the ledger), a draft, a pull request that touches a protected path (the
  // merge policy's deny list, the hand-over is the dispatcher's), a pull request with a job of its own running or queued. Returns the number handled.
  async sweepApproved(repository: string, pulls: Json[], now: number): Promise<number> {
    if (!this.config.forgeAccess || !this.config.mergePolicy.get(repository.toLowerCase())) return 0;
    let handled = 0;
    for (const pr of pulls) {
      const ref = this.approvedCandidate(repository, pr);
      if (!ref) continue;
      const sha = String(pr.head.sha).toLowerCase();
      const key = repository + '#' + pr.number + '@' + sha;
      if ((this.approvalCooldown.get(key) || 0) > now) continue;
      if (
        this.activeOn(repository, pr.number, ref.issueKey) ||
        this.merger.ledger?.holds.has(prKey(repository, pr.number))
      )
        continue;
      try {
        if (!(await this.merger.reviewOf(repository, pr.number, sha)).ok) continue;
        if (!(await this.merger.ciGreen(repository, sha))) continue;
        const policy = this.config.mergePolicy.get(repository.toLowerCase())!;
        if (
          (await this.merger.changedFiles(repository, pr.number)).some((name) =>
            policy.deny.some((pattern) => pattern.test(name)),
          )
        )
          continue;
      } catch (error) {
        this.logger.error('approval sweep: could not read ' + repository + '#' + pr.number + ':', error.message);
        continue;
      }
      this.approvalCooldown.set(key, now + APPROVAL_RECHECK_MS);
      this.logger.error(
        repository +
          '#' +
          pr.number +
          ': approved and green at head ' +
          sha.slice(0, 7) +
          ' but not merged, the approval sweep hands it to the merger',
      );
      handled += 1;
      await this.merger.handle(this.approvalEvent(repository, pr, ref.issue));
    }
    return handled;
  }

  // The candidates of sweepApproved: an open agent, revert or listed bot pull request in this repository, with the approval label, no label that
  // holds it back, not a draft, from the repository itself; `issueKey` is its ledger key ("repo#<issue>" or "repo!pr<n>").
  approvedCandidate(repository: string, pr: Json): { issue: number; issueKey: string } | null {
    if (
      !pr ||
      pr.state !== 'open' ||
      pr.merged ||
      this.isDraft(pr) ||
      typeof pr.head?.sha !== 'string' ||
      !/^[0-9a-f]{40,64}$/i.test(pr.head.sha)
    )
      return null;
    if (!Number.isSafeInteger(pr.number) || pr.number <= 0) return null;
    if (
      typeof pr.head?.repo?.full_name === 'string' &&
      pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase()
    )
      return null;
    const labels = (Array.isArray(pr.labels) ? pr.labels : []).map((label: Json) => label?.name);
    if (
      !labels.includes(this.config.approvedLabel) ||
      [this.config.blockedLabel, this.config.holdLabel].some((name) => labels.includes(name))
    )
      return null;
    const created = Date.parse(pr.created_at || '');
    if (!Number.isFinite(created) || this.now() - created > MAX_AGE_MS) return null;
    const ref = pullBranch(pr);
    const agent = issueOfBranch(ref);
    const name = repository.toLowerCase();
    if (agent !== null) return { issue: agent, issueKey: ticketKey(name, agent) };
    const bots = {
      authors: this.config.botAuthors,
      prefixes: this.config.botBranchPrefixes,
      repos: this.config.botRepos,
    };
    if (REVERT_BRANCH.test(ref) || isBotPull(bots, pr, repository))
      return { issue: pr.number, issueKey: botKey(name, pr.number) };
    return null;
  }

  // The event the approval safety net hands to Merger.handle: the pull request, as the approval label event carries it (the merger reads the rest).
  approvalEvent(repository: string, pr: Json, issue: number): ForgeEvent {
    const base = pr.base?.repo || {};
    return {
      type: 'pull_request.approved',
      source: this.forge.kind,
      action: 'sweep',
      label: this.config.approvedLabel,
      repository: {
        full_name: repository,
        clone_url: base.clone_url || null,
        html_url: base.html_url || null,
        default_branch: base.default_branch || null,
      },
      issue: {
        number: issue,
        title: String(pr.title || '').slice(0, 1000),
        body: '',
        html_url: pr.html_url || null,
        comments: 0,
        labels: [],
      },
      pull_request: { number: pr.number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
      sender: { login: null },
    } as ForgeEvent;
  }

  // The event the watchdog hands to the dispatcher: the pull request and its ticket, as a sweep event carries them (no run is started by it).
  // A bot or revert pull request (`bot`) has no ticket of its own: its ledger key is "repo!pr<n>", as for any bot pull request.
  stuckEvent(repository: string, pr: Json, issue: number, bot: boolean): ForgeEvent {
    const base = pr.base?.repo || {};
    return {
      type: 'ci.success',
      source: this.forge.kind,
      action: 'stuck',
      ...(bot ? { bot: true } : {}),
      repository: {
        full_name: repository,
        clone_url: base.clone_url || null,
        html_url: base.html_url || null,
        default_branch: base.default_branch || null,
      },
      issue: {
        number: issue,
        title: String(pr.title || '').slice(0, 1000),
        body: '',
        html_url: pr.html_url || null,
        comments: 0,
        labels: [],
      },
      pull_request: { number: pr.number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
      sender: { login: null },
    } as ForgeEvent;
  }

  // The event a green commit makes (see onBranchPush and normalizeCiRun): a ci.success of this pull request, with the action `sweep`.
  eventOf(
    repository: string,
    pr: Json,
    candidate: { issue: number; bot: boolean },
    sha: string,
    label: string,
    state: 'green' | 'no_ci',
  ): ForgeEvent {
    const base = pr.base?.repo || {};
    return {
      type: 'ci.success',
      source: this.forge.kind,
      action: 'sweep',
      ...(candidate.bot ? { bot: true } : {}),
      label,
      repository: {
        full_name: repository,
        clone_url: base.clone_url || null,
        html_url: base.html_url || null,
        default_branch: base.default_branch || null,
      },
      issue: {
        number: candidate.issue,
        title: String(pr.title || '').slice(0, 1000),
        body: String(pr.body || '').slice(0, 50000),
        html_url: pr.html_url || null,
        comments: Number.isSafeInteger(pr.comments) && pr.comments > 0 ? pr.comments : 0,
        labels: [],
      },
      pull_request: { number: pr.number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
      ci: {
        run_id: null,
        workflow: '',
        commit_sha: sha,
        status: state === 'no_ci' ? 'no_ci' : 'success',
        html_url: null,
      },
      sender: { login: pr.user?.login || null },
    };
  }
}
