// UPDATE_BRANCHES: when the default branch moves, the open agent pull requests are brought up to date (or a conflict round starts), once the
// branch has been quiet for a while; a run that ends on a pull request has its branch looked at too.
import { isDry } from '../dry.ts';
import { metrics } from '../metrics.ts';
import type { Facts } from '../notify/texts.ts';
import type { JobStore } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Json, Logger, PushEvent } from '../types.ts';
import { prKey, ticketKey } from '../utils/keys.ts';
import { pullBranch } from './bot.ts';
import type { Merger } from './merge.ts';

// What BranchRefresher reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. Read through the host on every call,
// so that a test that swaps the config or a fake keeps working.
export interface BranchRefresherHost {
  config: DirectConfig;
  forge: Forge;
  jobs: JobStore;
  logger: Logger;
  now: () => number;
  merger: Pick<Merger, 'clearApproval' | 'reviewOf'>;
  issueKey(event: ForgeEvent): string;
  conflictRoundsOf(event: ForgeEvent): number;
  tick(): Promise<void>;
  roundsUsedUp(event: ForgeEvent, limitName?: 'CONFLICT_ROUNDS' | 'MAX_ROUNDS', onMarked?: () => void): Promise<void>;
  markForHuman(
    event: ForgeEvent,
    text: string,
    reason?: string,
    facts?: Partial<Facts>,
    onMarked?: () => void,
  ): Promise<void>;
}

export type OrphanConflictOutcome = 'conflict' | 'branch_update' | 'handover' | 'deferred' | 'none';

const validSha = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);

const REFRESH_BRANCH = /^ai\/issue-(\d+)$/;

export class BranchRefresher {
  host: BranchRefresherHost;
  lastUpdate = new Map<string, number>(); // repository#pr -> when ForgeHands last updated its branch (the cooldown)
  mainMoved = new Map<string, { at: number; event: PushEvent }>(); // repository -> { at, event }: the default branch moved, look at the pull requests after the delay

  constructor(host: BranchRefresherHost) {
    this.host = host;
  }

  // The default branch of a repository moved. Remember the newest push and look at the pull requests once it has been quiet for a while.
  onMainMoved(event: PushEvent): string {
    if (!this.host.config.updateBranches || !this.host.config.forgeAccess) return 'branch_updates_off';
    this.mainMoved.set(event.repository.full_name.toLowerCase(), { at: this.host.now(), event });
    return 'scheduled';
  }

  async refreshMoved(now: number): Promise<boolean> {
    let changed = false;
    for (const [repository, moved] of [...this.mainMoved]) {
      if (now - moved.at < this.host.config.branchUpdateDelayMs) continue;
      this.mainMoved.delete(repository);
      try {
        if (await this.refreshBranches(moved.event)) changed = true;
      } catch (error) {
        this.host.logger.error('could not look at the pull requests of ' + repository + ':', error.message);
      }
    }
    return changed;
  }

  // Keep open agent pull requests current without rewriting a reviewed head unless it conflicts.
  async refreshBranches(event: PushEvent): Promise<boolean> {
    const tip = event.after;
    const pulls = await this.host.forge.listPulls(event.repository.full_name, { state: 'open', limit: 50 });
    let changed = false;
    let deferred = false;
    for (const pr of Array.isArray(pulls) ? pulls : []) {
      const outcome = await this.refreshPull(event, pr, tip);
      if (outcome.changed) changed = true;
      if (outcome.deferred) deferred = true;
    }
    // Look again later at what was postponed (the CI run ended, the cooldown passed).
    if (deferred) this.mainMoved.set(event.repository.full_name.toLowerCase(), { at: this.host.now(), event });
    return changed;
  }

  // The sweep cannot infer a conflict from WIP mergeability or from an unknown default-branch tip.
  async recoverOrphanConflict(repository: string, pr: Json): Promise<OrphanConflictOutcome> {
    const { forge, config, jobs } = this.host;
    const repo = repository.toLowerCase();
    if (!config.forgeAccess || !config.allowedRepos.has(repo) || isDry(config, repo)) return 'deferred';
    const match = REFRESH_BRANCH.exec(pullBranch(pr));
    const issue = Number(match?.[1]);
    if (
      !match ||
      !Number.isSafeInteger(issue) ||
      issue <= 0 ||
      !Number.isSafeInteger(pr.number) ||
      pr.number <= 0 ||
      !validSha(pr.head?.sha)
    )
      return 'deferred';
    try {
      const current = await forge.getPull(repository, pr.number);
      if (
        current?.number !== pr.number ||
        current.state !== 'open' ||
        current.merged ||
        current.head?.sha?.toLowerCase() !== pr.head.sha.toLowerCase() ||
        current.head.ref !== pr.head.ref ||
        current.head.repo?.full_name?.toLowerCase() !== repo ||
        !Array.isArray(current.labels)
      )
        return 'deferred';
      const wip = forge.isWip(current.title);
      if ((current as typeof current & { draft?: boolean }).draft && !wip) return 'deferred';
      const labels = current.labels.map((label) => label?.name);
      if (
        labels.some(
          (label) =>
            !label ||
            config.routes.has(label) ||
            [config.holdLabel, config.blockedLabel, config.approvedLabel, config.changesLabel, 'ai:escalate'].includes(
              label,
            ),
        )
      )
        return 'deferred';
      const issueKey = repo + '#' + issue;
      if (
        jobs.reviewRounds.get(prKey(repo, current.number))?.escalation ||
        jobs
          .list()
          .some(
            (job) =>
              ['waiting', 'queued', 'running'].includes(job.status) &&
              (job.key.split(':')[0] === issueKey ||
                (job.event?.repository?.full_name.toLowerCase() === repo &&
                  job.event.pull_request?.number === current.number)),
          )
      ) {
        return 'deferred';
      }
      const main = (await forge.getRepository?.(repository))?.default_branch;
      if (!main || !current.base?.ref) return 'deferred';
      if (current.base.ref !== main) return 'none';
      if (!validSha(current.merge_base)) return 'deferred';
      const tip = await forge.branchTip(repository, main);
      if (!validSha(tip)) return 'deferred';
      if (tip.toLowerCase() === current.merge_base.toLowerCase()) return 'none';
      const event: PushEvent = {
        source: forge.kind,
        type: 'push.default',
        repository: { full_name: repository, default_branch: main, clone_url: null, html_url: null },
        sender: { login: null },
        after: tip,
      };
      if (wip) {
        if (!config.updateBranches) return 'deferred';
        const outcome = await this.refreshPull(event, current, tip, true);
        return outcome.action ?? (outcome.updating ? 'branch_update' : outcome.deferred ? 'deferred' : 'none');
      }
      if (current.mergeable !== false) return current.mergeable === true ? 'none' : 'deferred';
      return this.startConflictRoundOutcome(
        {
          ...event,
          issue: {
            number: issue,
            title: current.title.slice(0, 1000),
            body: current.body?.slice(0, 50000) ?? '',
            html_url: null,
            comments: 0,
            labels: labels.filter((label): label is string => Boolean(label)),
          },
          pull_request: { number: current.number, head_ref: current.head.ref, html_url: current.html_url ?? null },
        },
        tip,
      );
    } catch {
      this.host.logger.error('Orphan recovery: required forge evidence was unavailable');
      return 'deferred';
    }
  }

  // One open pull request against the default branch at `tip`: bring it up to date, or start a conflict round when the rebase conflicts.
  async refreshPull(
    event: PushEvent,
    pr: Json,
    tip: string,
    strict = false,
  ): Promise<{ changed: boolean; deferred: boolean; updating?: boolean; action?: OrphanConflictOutcome }> {
    const none = { changed: false, deferred: false };
    const base = event.repository.full_name.toLowerCase() + '#';
    const match = REFRESH_BRANCH.exec(pullBranch(pr));
    if (!match || pr.state !== 'open' || pr.merged || !pr.merge_base || pr.merge_base === tip) return none;
    if (pr.head?.repo?.full_name && pr.head.repo.full_name.toLowerCase() !== event.repository.full_name.toLowerCase())
      return none;
    const issue = Number(match[1]);
    if (this.host.jobs.list(true).some((job) => job.key.startsWith(base + issue + ':'))) return none;
    const labels = (pr.labels || []).map((label: Json) => label.name);
    if (labels.includes(this.host.config.blockedLabel)) return none;
    const approved = labels.includes(this.host.config.approvedLabel);
    const prEvent = {
      ...event,
      pull_request: { number: pr.number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
      issue: {
        number: issue,
        title: String(pr.title || '').slice(0, 1000),
        body: String(pr.body || '').slice(0, 50000),
        html_url: pr.html_url || null,
        comments: 0,
        labels,
      },
    };
    let reviewed = approved;
    if (!reviewed) {
      try {
        reviewed = (await this.host.merger.reviewOf(event.repository.full_name, pr.number, pr.head.sha)).ok;
      } catch {
        if (strict) return { ...none, deferred: true };
        reviewed = false;
      }
    }
    if (reviewed) {
      if (pr.mergeable !== false || this.host.forge.isWip(String(pr.title || ''))) return none;
    } else {
      const overlap = await this.touchesSameFiles(event, pr, tip, strict);
      if (overlap === undefined) return { ...none, deferred: true };
      if (!overlap) return none;
    }
    const hold = await this.updateHold(event, pr, strict);
    if (hold) {
      this.host.logger.error(event.repository.full_name + '#' + pr.number + ': update postponed (' + hold + ')');
      return { changed: false, deferred: true };
    }
    this.lastUpdate.set(base + pr.number, this.host.now());
    try {
      if ((await this.host.forge.updateBranch(event.repository.full_name, pr.number)) === 'conflict') {
        metrics.inc('forgehands_branch_conflicts_total');
        const action = await this.startConflictRoundOutcome(prEvent, tip);
        return { ...none, changed: action === 'conflict', ...(strict ? { action } : {}) };
      }
      this.host.logger.error(
        event.repository.full_name + '#' + pr.number + ' brought up to date with the default branch',
      );
      if (reviewed) await this.host.merger.clearApproval(prEvent);
      metrics.inc('forgehands_branch_updates_total');
      return { ...none, updating: true };
    } catch (error) {
      this.host.logger.error('could not update #' + pr.number + ':', error.message);
      return strict ? { ...none, deferred: true } : none;
    }
  }

  async refreshMergeConflict(event: ForgeEvent, pr: Json): Promise<'updating' | 'handled' | 'unavailable'> {
    if (!this.host.config.updateBranches || !this.host.config.forgeAccess || !event.repository.default_branch)
      return 'unavailable';
    if (!REFRESH_BRANCH.test(pullBranch(pr))) return 'unavailable';
    const tip = await this.host.forge.branchTip(event.repository.full_name, event.repository.default_branch);
    if (!tip) return 'unavailable';
    const push: PushEvent = { ...event, type: 'push.default', after: tip };
    const outcome = await this.refreshPull(push, pr, tip);
    if (outcome.changed) this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
    if (outcome.deferred) this.onMainMoved(push);
    return outcome.updating ? 'updating' : 'handled';
  }
  // The default branch may have moved while a run on this pull request was active (such a pull request is left alone, see refreshPull), and
  // no later push brings it back into view. When the run ends, look at the pull request once: the same update, the same conflict round.
  async checkBranchAfterRun(job: Job): Promise<void> {
    const event = job.event;
    // A dependency bot keeps its own branch current (Renovate rebases itself).
    if (!this.host.config.updateBranches || !this.host.config.forgeAccess || !event?.pull_request || event.bot) return;
    const kind = this.host.config.routes.get(job.label)?.kind;
    if (kind === 'conflict' || kind === 'sensitive_review') return;
    try {
      const branch = event.repository.default_branch;
      if (!branch) return;
      const tip = await this.host.forge.branchTip(event.repository.full_name, branch);
      if (typeof tip !== 'string' || !tip) return;
      const pr = await this.host.forge.getPull(event.repository.full_name, event.pull_request.number);
      const push = {
        type: 'push.default',
        source: this.host.forge.kind,
        repository: event.repository,
        sender: event.sender,
        after: tip,
      } as unknown as PushEvent;
      const outcome = await this.refreshPull(push, pr, tip);
      if (outcome.deferred)
        this.mainMoved.set(event.repository.full_name.toLowerCase(), { at: this.host.now(), event: push });
      if (outcome.changed) this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
    } catch (error) {
      this.host.logger.error(
        'could not look at the branch of #' + event.pull_request.number + ' after its run:',
        error.message,
      );
    }
  }

  // Can the rebase of this pull request conflict? Only if the default branch changed a file since the merge base that the pull request
  // changes too. Anything unclear (a failing call, a list that may be cut off) counts as yes.
  async touchesSameFiles(event: PushEvent, pr: Json, tip: string, strict = false): Promise<boolean | undefined> {
    try {
      const compare = await this.host.forge.compare(event.repository.full_name, pr.merge_base, tip);
      const ours = await this.host.forge.pullFiles(event.repository.full_name, pr.number, 100);
      if (
        !Array.isArray(compare?.files) ||
        !Array.isArray(ours) ||
        ours.length >= 100 ||
        ((compare.total_commits ?? 0) > 0 && compare.files.length === 0)
      )
        return strict ? undefined : true;
      const names = (list: Json[]) => list.flatMap((file) => [file.filename, file.previous_filename]).filter(Boolean);
      const theirs = new Set(names(compare.files));
      return names(ours).some((name) => theirs.has(name));
    } catch (error) {
      this.host.logger.error('could not compare #' + pr.number + ' with the default branch:', error.message);
      return strict ? undefined : true;
    }
  }

  // Why the update of this pull request has to wait, or null: CI still runs on its head commit, or its branch was updated recently.
  async updateHold(event: PushEvent, pr: Json, strict = false): Promise<string | null> {
    const last = this.lastUpdate.get(ticketKey(event.repository.full_name, pr.number));
    if (last && this.host.now() - last < this.host.config.branchUpdateMinIntervalMs) return 'cooldown';
    try {
      const status = await this.host.forge.commitStatus(event.repository.full_name, pr.head.sha);
      if (status?.state === 'pending' && status.total_count > 0) return 'CI is still running';
    } catch (error) {
      this.host.logger.error('could not read the status of #' + pr.number + ':', error.message);
      if (strict) return 'CI status unavailable';
    }
    return null;
  }

  // The branch of a pull request conflicts with the default branch: a round of the worker resolves it (rebase and one force push are
  // allowed in this round and only here). Counts against CONFLICT_ROUNDS, not MAX_ROUNDS; without a conflict route, or when those rounds are used up, a human is called.
  async startConflictRound(event: ForgeEvent, tip: string): Promise<boolean> {
    return (await this.startConflictRoundOutcome(event, tip)) === 'conflict';
  }

  private async startConflictRoundOutcome(
    event: ForgeEvent,
    tip: string,
  ): Promise<'conflict' | 'handover' | 'deferred'> {
    let handed = false;
    const marked = () => {
      handed = true;
    };
    const route = [...this.host.config.routes].find(([, entry]) => entry.kind === 'conflict')?.[0];
    const number = event.pull_request!.number;
    if (!route) {
      await this.host.markForHuman(
        event,
        'ForgeHands: the pull request conflicts with ' +
          (event.repository.default_branch || 'the default branch') +
          ' and no conflict round is configured. A human has to resolve it.',
        'conflict',
        {},
        marked,
      );
      return handed ? 'handover' : 'deferred';
    }
    const key = this.host.issueKey(event) + ':' + route + ':' + tip.slice(0, 8);
    if (this.host.jobs.list().some((job) => job.key === key)) return 'deferred';
    if (this.host.conflictRoundsOf(event) >= this.host.config.conflictRounds) {
      await this.host.roundsUsedUp(event, 'CONFLICT_ROUNDS', marked);
      return handed ? 'handover' : 'deferred';
    }
    this.host.jobs.add({
      key,
      label: route,
      status: 'queued',
      created: this.host.now(),
      event: { ...event, type: 'pull_request.conflict', label: route, base_sha: tip },
    });
    await this.host.merger.clearApproval(event);
    this.host.logger.error(
      this.host.issueKey(event) +
        ': pull request #' +
        number +
        ' conflicts with the default branch, conflict round queued',
    );
    return 'conflict';
  }
}
