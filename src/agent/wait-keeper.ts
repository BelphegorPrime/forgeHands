// The waits of the ledger kept moving: waits on the files of older tickets (WAIT_FOR_SAME_FILES) are released when those tickets end, and a
// cycle of waits is broken so that no ticket waits for itself.

import { metrics } from '../metrics.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge, Issue } from '../types/forge.ts';
import type { DirectConfig, Job, Logger } from '../types.ts';
import { issueOfKey, repositoryOfKey, ticketKey } from '../utils/keys.ts';
import { anyOverlap } from '../utils/path-overlap.ts';
import { issueOfBranch, pullBranch } from './bot.ts';
import { parseDeclaredFiles } from './files.ts';
import { ACTIVE_STATUSES, DEP_CACHE_MS, DEP_READS_PER_PASS, FILE_PULLS_LOOKED_AT } from './run-states.ts';
import { jobTicketKey, waitGraph } from './waits.ts';

// What WaitKeeper reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. Read through the host on every call,
// so that a test that swaps the config or a fake keeps working.
export interface WaitKeeperHost {
  config: DirectConfig;
  forge: Forge;
  jobs: JobLedger;
  logger: Logger;
  now: () => number;
  tick(): Promise<void>;
}

// The branch a job is for: the one it was admitted on, or the default branch for a job from before base_branch was stored.
function jobBase(job: Job, defaultBranch: string | null | undefined): string | null {
  return job.base_branch || defaultBranch || null;
}

export class WaitKeeper {
  host: WaitKeeperHost;
  // Same-files waits not taken ("repo#j>repo#t") and dependency cycles logged: each once, in memory.
  cyclePairs = new Set<string>();
  cyclesLogged = new Set<string>();
  // The open dependencies read from the forge for the wait graph: ticket key -> when read and what was open (a failed read is an empty answer).
  depCache = new Map<string, { at: number; open: string[] }>();
  depReads = 0; // reads spent in the current pass
  // The last self-check of each ticket (a complete read, see reconcileCachedSelfWaits): its own throttle, apart from the graph cache above.
  selfAttempts = new Map<string, number>();

  constructor(host: WaitKeeperHost) {
    this.host = host;
  }

  // WAIT_FOR_SAME_FILES: the older issues (lower numbers) whose files this worker job's issue also declares, because they have an open agent
  // pull request that changes them, or a job in the ledger and the same declared files. The oldest goes first, so no ticket ever waits
  // for a newer one and two tickets cannot wait for each other. Any failing read means "not held": a ticket is never stuck on a guess.
  async filesBlockers(job: Job): Promise<number[]> {
    const event = job.event;
    const mine = parseDeclaredFiles(event.issue.body);
    if (!this.host.config.waitForSameFiles || !this.host.config.forgeAccess || !mine.length) return [];
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const defaultBranch = event.repository.default_branch;
    // Only work on the same base can change the files this ticket starts from: a ticket on another branch is not held back by it.
    const base = jobBase(job, defaultBranch);
    const blockers = new Set<number>();
    try {
      const pulls = await this.host.forge.listPulls(repository, { state: 'open', limit: FILE_PULLS_LOOKED_AT });
      const sameBase = (Array.isArray(pulls) ? pulls : []).filter((pr) => (pr.base?.ref || defaultBranch) === base);
      for (const pr of sameBase.slice(0, FILE_PULLS_LOOKED_AT)) {
        const other = issueOfBranch(pullBranch(pr)) ?? 0;
        if (!other || other >= number || blockers.has(other)) continue;
        const files = await this.host.forge.pullFiles(repository, pr.number, 100);
        const names = (Array.isArray(files) ? files : []).flatMap((file) =>
          [file.filename, file.previous_filename].filter((name): name is string => !!name),
        );
        if (anyOverlap(mine, names)) blockers.add(other);
      }
      for (const other of this.host.jobs.list(true)) {
        const issue = other.event?.issue;
        if (!issue || other.event.bot || other.event.repository.full_name.toLowerCase() !== repository.toLowerCase())
          continue;
        if (issue.number >= number || blockers.has(issue.number) || !ACTIVE_STATUSES.has(other.status)) continue;
        if (this.host.config.epicLabels.has(other.label) || !anyOverlap(mine, parseDeclaredFiles(issue.body))) continue;
        // A job for another base changes other files, so it does not hold this ticket back.
        if (jobBase(other, other.event.repository.default_branch) !== base) continue;
        if ((await this.host.forge.getIssue(repository, issue.number))?.state === 'open') blockers.add(issue.number);
      }
    } catch (error) {
      this.host.logger.error(
        'could not compare the files of #' + number + ' with the open work, it is not held back:',
        error.message,
      );
      return [];
    }
    // A blocker that already waits for this ticket (explicit dependencies and the waits in force) would make a cycle: it is not waited for.
    const me = ticketKey(repository, number);
    const kept: number[] = [];
    for (const other of [...blockers].sort((a, b) => a - b)) {
      const key = ticketKey(repository, other);
      if (!(await this.waitReaches(key, me, true))) kept.push(other);
      else this.noteCycle(me, key);
    }
    return kept;
  }

  // Whether `to` is waited for, directly or through other waits, starting from `from`: the waits in force (the ledger's waiting jobs, explicit and, with
  // `files`, same-files) and, for a ticket that has no waiting job with explicit dependencies, its open dependencies in the forge (forgeEdges).
  async waitReaches(from: string, to: string, files: boolean): Promise<boolean> {
    const ledger = waitGraph(this.host.jobs.list(), files);
    const explicit = waitGraph(this.host.jobs.list(), false);
    const seen = new Set([from]);
    const queue = [from];
    for (let i = 0; i < queue.length; i += 1) {
      const node = queue[i];
      if (node === to) return true;
      const edges = new Set(ledger.get(node) ?? []);
      if (!explicit.has(node)) for (const next of await this.forgeEdges(node)) edges.add(next);
      for (const next of edges) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  }

  // The open dependencies of a ticket, read from the forge. Cached per ticket for DEP_CACHE_MS; a failed read counts as none (cached too, so the
  // ticket is not read again in that time); past DEP_READS_PER_PASS reads in a pass the answer is none for now (not cached). A ticket whose jobs are
  // all archived (closed on the status page) is not read: its open dependencies do not hold anything back.
  async forgeEdges(node: string): Promise<string[]> {
    const cached = this.depCache.get(node);
    if (cached && this.host.now() - cached.at < DEP_CACHE_MS) return cached.open;
    await this.readForgeDependencies(node);
    const refreshed = this.depCache.get(node);
    return refreshed !== cached ? (refreshed?.open ?? []) : [];
  }

  // A graph read also refreshes the wait graph cache. A failed request is cacheable for graph traversal, but is never evidence of absence.
  // A complete self-check read (`complete`) is throttled on its own and leaves the graph cache alone, so it cannot make the graph see a ticket as blocked-free.
  private async readForgeDependencies(node: string, complete = false): Promise<Issue[] | null> {
    if (!this.host.config.forgeAccess || this.host.jobs.isClosed(node) || this.depReads >= DEP_READS_PER_PASS) {
      return null;
    }
    if (complete) {
      const last = this.selfAttempts.get(node);
      if (last !== undefined && this.host.now() - last < DEP_CACHE_MS) return null;
      this.selfAttempts.set(node, this.host.now());
    }
    const own = this.host.jobs.list().find((job) => jobTicketKey(job) === node);
    const at = own?.event.repository.full_name ?? repositoryOfKey(node);
    const number = issueOfKey(node);
    let open: string[] = [];
    let dependencies: Issue[] | null = null;
    try {
      const source = repositoryOfKey(node);
      const seen = new Set<string>();
      const all: Issue[] = [];
      // Forgejo paginates this API without pagination headers. Read through an
      // empty page, even after a short page: the instance may clamp our limit.
      for (let page = 1; page <= 4 && this.depReads < DEP_READS_PER_PASS; page += 1) {
        this.depReads += 1;
        const rows = await this.host.forge.dependencies(at, number, complete ? { page, limit: 20 } : undefined);
        if (!Array.isArray(rows)) break;
        if (complete && rows.length === 0) {
          dependencies = all;
          break;
        }
        open.push(
          ...rows
            .filter(
              (issue) =>
                issue?.state === 'open' &&
                issue.dependencyRepository === source &&
                Number.isSafeInteger(issue.number) &&
                issue.number > 0,
            )
            .map((issue) => source + '#' + issue.number),
        );
        if (!complete) break;
        if (
          rows.some(
            (issue) =>
              !Number.isSafeInteger(issue?.number) ||
              issue.number <= 0 ||
              (issue.state !== 'open' && issue.state !== 'closed'),
          )
        )
          break;
        const keys = rows.map((issue) => ticketKey(issue.dependencyRepository ?? '', issue.number));
        if (keys.some((key) => seen.has(key)) || new Set(keys).size !== keys.length) break;
        for (const key of keys) seen.add(key);
        all.push(...rows);
      }
    } catch (error) {
      this.host.logger.error(
        'could not read the dependencies of #' + number + ', its waits are not known for now:',
        error.message,
      );
    }
    if (!complete) this.depCache.set(node, { at: this.host.now(), open });
    return dependencies;
  }

  // A verified self-edge in the cached ledger can outlive the corresponding
  // Forgejo dependency. Do not repair ordinary waits or release any job here.
  async reconcileCachedSelfWaits(): Promise<void> {
    const { forge, jobs } = this.host;
    if (forge.kind !== 'forgejo' || !this.host.config.forgeAccess) return;
    const checked = new Map<string, Issue[] | null>();
    const changes: { job: Job; waiting: number[]; local: number[]; next: number[]; nextLocal: number[] }[] = [];
    for (const job of jobs.list('waiting')) {
      const number = job.event.issue.number;
      const waiting = job.waiting_for;
      const local = job.waiting_for_local;
      if (
        job.event.bot ||
        job.event.pull_request ||
        job.waiting_for_run ||
        !waiting?.includes(number) ||
        !local?.includes(number)
      )
        continue;
      const key = jobTicketKey(job);
      if (!checked.has(key)) checked.set(key, await this.readForgeDependencies(key, true));
      const dependencies = checked.get(key);
      if (!dependencies || job.status !== 'waiting' || job.waiting_for !== waiting || job.waiting_for_local !== local)
        continue;

      const sameNumber = dependencies.filter((issue) => issue.number === number);
      const repository = repositoryOfKey(key);
      if (sameNumber.some((issue) => !issue.dependencyRepository || issue.dependencyRepository === repository))
        continue;
      // A different repository can have the same number. Keep the bare wait
      // unless the fresh list rules out every edge bearing that number.
      changes.push({
        job,
        waiting,
        local,
        next: sameNumber.length ? waiting : waiting.filter((candidate) => candidate !== number),
        nextLocal: local.filter((candidate) => candidate !== number),
      });
    }
    const stable = changes.filter(
      ({ job, waiting, local }) =>
        job.status === 'waiting' && job.waiting_for === waiting && job.waiting_for_local === local,
    );
    if (!stable.length) return;
    for (const { job, next, nextLocal } of stable) {
      job.waiting_for = next;
      job.waiting_for_local = nextLocal;
    }
    try {
      await jobs.persist(this.host.now());
    } catch {
      for (const { job, waiting, local, next, nextLocal } of stable) {
        if (job.waiting_for === next) job.waiting_for = waiting;
        if (job.waiting_for_local === nextLocal) job.waiting_for_local = local;
      }
      this.host.logger.error('could not save reconciled Forgejo self-dependencies; waits were kept');
    }
  }

  // Legacy bare waits and version-4 rows migrated with an empty local subset can recover
  // priority only from current, repository-qualified Forge evidence. Share the wait graph's
  // cache and per-pass read budget; never release or add actual waits during this refresh.
  async refreshLocalPriorityWaits(): Promise<boolean> {
    const { config, jobs } = this.host;
    if (!config.forgeAccess || !config.priorityInherit || !config.priorityLabels.size) return false;
    let changed = false;
    for (const job of jobs.list('waiting')) {
      if (job.event.bot || job.event.pull_request || job.waiting_for_run || !job.waiting_for?.length) continue;
      if (job.waiting_for_local?.length) continue;
      const verified = await this.forgeEdges(jobTicketKey(job));
      if (job.status !== 'waiting' || !job.waiting_for?.length || job.waiting_for_local?.length) continue;
      const local = [...new Set(verified.map(issueOfKey).filter((number) => job.waiting_for!.includes(number)))];
      if (!local.length) continue;
      job.waiting_for_local = local;
      changed = true;
    }
    return changed;
  }

  // A same-files wait that closes a cycle is not taken: the older ticket already waits for this one, through explicit dependencies or other waits in
  // force. Logged and counted once per pair (`waiting` is a ticket key, `other` the older one).
  noteCycle(waiting: string, other: string): void {
    const pair = waiting + '>' + other;
    if (this.cyclePairs.has(pair)) return;
    this.cyclePairs.add(pair);
    metrics.inc('forgehands_wait_cycles_broken_total');
    const number = issueOfKey(other);
    this.host.logger.error(
      waiting + ': not waiting for #' + number + ' (same files): #' + number + ' is blocked by this ticket (cycle)',
    );
  }

  // The waits in force are read from the ledger (no forge read): a same-files wait that closes a cycle is dropped, the explicit dependencies never. A job
  // left with no wait is queued again. True when something changed.
  async breakWaitCycles(): Promise<boolean> {
    if (!this.host.config.waitForSameFiles) return false;
    let changed = false;
    for (const job of this.host.jobs.list('waiting')) {
      if (
        !job.waiting_for_files?.length ||
        job.waiting_for?.length ||
        job.waiting_for_run ||
        job.event.bot ||
        job.event.pull_request
      )
        continue;
      const me = jobTicketKey(job);
      const repository = job.event.repository.full_name.toLowerCase();
      const kept: number[] = [];
      for (const number of job.waiting_for_files) {
        const other = repository + '#' + number;
        if (await this.waitReaches(other, me, true)) this.noteCycle(me, other);
        else kept.push(number);
      }
      if (kept.length === job.waiting_for_files.length) continue;
      changed = true;
      if (kept.length) job.waiting_for_files = kept;
      else {
        job.status = 'queued';
        delete job.waiting_for_files;
        this.host.logger.error(job.key + ' no longer waits for the files of older tickets (cycle)');
      }
    }
    return changed;
  }

  // Look again at the jobs that wait for the same files and queue those whose older tickets are gone. Called when something may have
  // been freed (a push to the default branch, a closed issue, a run that ended); startJob checks once more before a worker starts.
  async releaseFileWaits(): Promise<boolean> {
    if (!this.host.config.waitForSameFiles) return false;
    let changed = false;
    for (const job of this.host.jobs.list('waiting')) {
      if (!job.waiting_for_files?.length || job.waiting_for?.length) continue;
      const blockers = await this.filesBlockers(job);
      if (blockers.length) {
        job.waiting_for_files = blockers;
        continue;
      }
      job.status = 'queued';
      delete job.waiting_for_files;
      this.host.logger.error(job.key + ' no longer waits for the files of older tickets');
      changed = true;
    }
    return changed;
  }

  // The same, from outside a pass (a webhook): save and start what was released.
  async releaseFileWaitsNow(): Promise<void> {
    try {
      if (!(await this.releaseFileWaits())) return;
      await this.host.jobs.persist(this.host.now());
      this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
    } catch (error) {
      this.host.logger.error('could not release the tickets that wait for the same files:', error.message);
    }
  }
}
