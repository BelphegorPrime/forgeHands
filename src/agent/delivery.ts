// What a run that ended left behind: a worker run must leave a pull request, a comment or a closed issue (else it runs once more, escalates or
// goes to the human), and a review run must leave a verdict.
import { isDry } from '../dry.ts';
import { forgeTraits } from '../forge/traits.ts';
import { metrics } from '../metrics.ts';
import type { Facts } from '../notify/texts.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Comment, Forge, Issue, PullRequest } from '../types/forge.ts';
import type { AttemptRecord, DirectConfig, ForgeEvent, Job, Json, Logger } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import { agentBranch, pullBranch } from './bot.ts';
import type { CloneFailureReport, CloneTrialOutcome } from './clone-breaker.ts';
import { classifyCloneHandback } from './clone-handback.ts';
import { controlBlocks } from './control.ts';
import { routeWithin } from './factory-routes.ts';
import { classifyHandback, type HandbackRouter, handbackOf } from './handback.ts';
import { retryInfra } from './infra-failure.ts';
import type { Merger } from './merge.ts';
import { parseReviewEvidence } from './review-evidence.ts';
import type { RunWatcher } from './run-watcher.ts';
import { detectScopeHandback } from './scope-handback.ts';
import { extendScopeFiles } from './scope-request.ts';

// What DeliveryCheck reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. Read through the host on every call,
// so that a test that swaps the config or a fake keeps working.
export interface DeliveryCheckHost {
  config: DirectConfig;
  forge: Forge;
  jobs: JobLedger;
  logger: Logger;
  now: () => number;
  forgeLoginForToken(
    token: string | undefined,
    options?: { fresh?: boolean; logFailure?: boolean },
  ): Promise<string | undefined>;
  isPlannerLabel(label: string): boolean;
  markForHuman(
    event: ForgeEvent,
    text: string,
    reason?: string,
    facts?: Partial<Facts>,
    onMarked?: () => void,
  ): Promise<void>;
  operatorDependencies(repository: string, number: number): Promise<Issue[]>;
  waitForOperator(job: Job, prerequisites: Issue[]): Promise<void>;
  reportCloneFailure(report: CloneFailureReport, repository: string): Promise<boolean>;
  settleCloneTrial(conversation: string, outcome: CloneTrialOutcome): Promise<boolean>;
  // The collaborators, each with only the calls this module makes.
  handback: Pick<HandbackRouter, 'handle'>;
  merger: Pick<Merger, 'nativeReviews'>;
  runWatcher: Pick<RunWatcher, 'reportFailure' | 'tierRunEnded'>;
}

// A pull request found by its branch name counts only when its head is in this repository: a fork can carry the same branch name.
// As evidence of a delivery, missing head data is accepted (it can only stop a report). As a source of clone failure reports it is not:
// verifiedSameRepository requires the head repository, so a fork whose data is missing cannot feed the clone breaker.
const sameRepository = (pr: PullRequest, repository: string): boolean => {
  const head = pr?.head?.repo?.full_name;
  return typeof head !== 'string' || head.toLowerCase() === repository.toLowerCase();
};
const verifiedSameRepository = (pr: PullRequest, repository: string): boolean => {
  const head = pr?.head?.repo?.full_name;
  return typeof head === 'string' && head.toLowerCase() === repository.toLowerCase();
};

type ScopeBaseline = NonNullable<NonNullable<Job['scope_launch']>['issue_baseline']>;
const scopeSha = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const scopeNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const scopeRepo = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value);

type CommentReads = {
  login: () => Promise<string | null>;
  parents: () => Promise<Issue[]>;
  comments: (number: number) => Promise<Comment[]>;
};

export class DeliveryCheck {
  host: DeliveryCheckHost;
  // Keyed by the job object itself, so the snapshot lives only as long as the attempt that read it.
  private pendingScope = new WeakMap<Job, ScopeBaseline | null>();
  constructor(host: DeliveryCheckHost) {
    this.host = host;
  }

  async readRoundHead(job: Job): Promise<string | undefined> {
    const { repository, pull_request: pull } = job.event;
    if (!pull || !this.host.config.forgeAccess) return undefined;
    try {
      const pr = await this.host.forge.getPull(repository.full_name, pull.number);
      if (pr?.state === 'open' && !pr.merged && typeof pr.head?.sha === 'string') return pr.head.sha || undefined;
    } catch (error) {
      this.host.logger.error('could not read the round head of ' + job.key + ':', error.message);
    }
    return undefined;
  }

  async judgeRoundHead(job: Job): Promise<'unchanged' | 'changed' | 'unknown'> {
    if (!job.round_start_head) return 'unknown';
    const head = await this.readRoundHead(job);
    return !head ? 'unknown' : head === job.round_start_head ? 'unchanged' : 'changed';
  }

  // Only a worker on a plain issue, with a worker token and outside a dry run, has a scope to compare: its baseline is read before the start.
  wantsScopeEvidence(job: Job): boolean {
    const { config } = this.host;
    const route = config.routes.get(job.label);
    const secrets = config.agentSecrets;
    const hasWorkerToken = Boolean(
      secrets[forgeTraits(config).tokenSecret] || (route?.forgejoTokenSecret && secrets[route.forgejoTokenSecret]),
    );
    return (
      job.status === 'queued' &&
      !controlBlocks(this.host.jobs, job) &&
      job.event.type !== 'epic.done' &&
      !config.epicLabels.has(job.label) &&
      !job.event.bot &&
      !job.event.same_head_review &&
      !job.event.pull_request &&
      route?.kind === 'issue' &&
      hasWorkerToken &&
      !this.host.isPlannerLabel(job.label) &&
      !isDry(config, job.event.repository.full_name)
    );
  }

  // Keep the result attempt-local until the start has succeeded and its worker identity has been confirmed.
  // A failed or missing read is stored as null: the next launch must read fresh evidence, never reuse a stale one.
  async captureScopeEvidence(job: Job): Promise<void> {
    const baseline = job.event.pull_request ? undefined : await this.issueScopeBaseline(job);
    this.pendingScope.set(job, baseline ?? null);
  }

  attachScopeEvidence(started: Job): void {
    if (!this.pendingScope.has(started)) return;
    const baseline = this.pendingScope.get(started) ?? null;
    this.pendingScope.delete(started);
    if (!started.scope_launch) return;
    if (baseline) started.scope_launch.issue_baseline = baseline;
    else delete started.scope_launch.issue_baseline;
  }

  discardScopeEvidence(job: Job): void {
    this.pendingScope.delete(job);
  }

  private async issueScopeBaseline(job: Job): Promise<ScopeBaseline | undefined> {
    const { forge, config } = this.host;
    const repository = job.event.repository.full_name;
    // GitLab now exposes the branch, the paged PR list and the issue reads this baseline needs, like Forgejo and Gitea.
    if (
      !config.forgeAccess ||
      !(config.forge === 'gitlab' || forgeTraits(config).scopeBaseline) ||
      !scopeRepo(repository) ||
      !scopeNumber(job.event.issue.number)
    )
      return;
    const branch = agentBranch(job.event.issue.number);
    try {
      let branchTip: string | null;
      try {
        branchTip = await forge.branchTip(repository, branch);
        // In the Forgejo adapter a successful but malformed branch response also produces null.
        if (!scopeSha(branchTip)) return;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== 'GET /branches/' + encodeURIComponent(branch) + ' -> HTTP 404'
        )
          return;
        branchTip = null;
      }
      const seen = new Set<number>();
      let pull: ScopeBaseline['pull'] = null;
      // Stop only on an empty page: a forge may cap page sizes below our requested limit.
      for (let page = 1; page <= 20; page++) {
        const entries = await forge.listPulls(repository, { state: 'all', limit: 50, page });
        if (!Array.isArray(entries) || entries.length > 50) return;
        if (!entries.length) return { branchTip, pull };
        for (const entry of entries) {
          if (!scopeNumber(entry?.number) || seen.has(entry.number)) return;
          seen.add(entry.number);
          const headRepo = entry?.head?.repo?.full_name;
          if (scopeRepo(headRepo) && !verifiedSameRepository(entry, repository)) continue;
          const ref = pullBranch(entry);
          if (!ref) return;
          if (ref !== branch) continue;
          if (!scopeRepo(headRepo) || !scopeSha(entry.head?.sha) || pull) return;
          pull = { pullNumber: entry.number, head: entry.head.sha };
        }
      }
    } catch {
      // If the forge cannot prove absence, there is no verified basis for a handback.
    }
  }

  async scopeDiscussion(job: Job): Promise<{ issue: Issue; pull: PullRequest | null } | null> {
    const launch = job.scope_launch;
    const { forge, config } = this.host;
    const { repository, issue: ref, pull_request: eventPull } = job.event;
    if (
      !launch ||
      !config.forgeAccess ||
      !(config.forge === 'gitlab' || forgeTraits(config).scopeBaseline) ||
      !scopeRepo(repository.full_name) ||
      !scopeNumber(ref.number) ||
      !job.conversation_id ||
      !job.started
    )
      return null;
    const key = repository.full_name;
    const branch = agentBranch(ref.number);
    try {
      const issue = await forge.getIssue(key, ref.number);
      if (issue?.number !== ref.number || issue.state !== 'open' || issue.pull_request) return null;
      if (eventPull) {
        if (!scopeNumber(eventPull.number) || !scopeSha(job.round_start_head)) return null;
        const pull = await forge.getPull(key, eventPull.number);
        return pull?.number === eventPull.number &&
          pull.state === 'open' &&
          pull.merged === false &&
          verifiedSameRepository(pull, key) &&
          pullBranch(pull) === branch &&
          pull.head?.sha === job.round_start_head
          ? { issue, pull }
          : null;
      }
      const baseline = launch.issue_baseline;
      if (!baseline) return null;
      const current = await this.issueScopeBaseline(job);
      if (
        !current ||
        baseline.branchTip !== current.branchTip ||
        baseline.pull?.pullNumber !== current.pull?.pullNumber ||
        baseline.pull?.head !== current.pull?.head
      )
        return null;
      if (!current.pull) return { issue, pull: null };
      const pull = await forge.getPull(key, current.pull.pullNumber);
      return pull?.number === current.pull.pullNumber &&
        verifiedSameRepository(pull, key) &&
        pullBranch(pull) === branch &&
        pull.head?.sha === current.pull.head &&
        pull.state === 'open' &&
        pull.merged === false
        ? { issue, pull }
        : null;
    } catch {
      return null;
    }
  }

  async findScopeHandback(job: Job): Promise<string[] | null> {
    // Gitea does not provide the same completeness guarantees; GitLab and Forgejo do, each in its own discussion namespace.
    const forge = this.host.config.forge;
    if (forge !== 'forgejo' && forge !== 'gitlab') return null;
    // The approval wrote the granted paths into the ticket, so the restarted worker can only repeat paths that are listed by now.
    const ticket = ticketKey(job.event.repository.full_name, job.event.issue.number);
    const restarted = this.host.jobs.scopeRequests.get(ticket)?.restartJobId === job.id;
    return detectScopeHandback(
      job,
      this.host.now(),
      this.host.jobs,
      this.host.forge,
      (current) => this.scopeDiscussion(current),
      forge !== 'gitlab',
      restarted,
    );
  }

  // A verified no-delivery report can ask for more scope, never grant it.
  async handleScopeHandback(job: Job): Promise<boolean> {
    const { config, jobs } = this.host;
    const { repository, issue, bot } = job.event;
    if (bot || this.host.isPlannerLabel(job.label)) return false;
    if (job.scopeHandback) return true;
    const paths = await this.findScopeHandback(job);
    if (!paths) return false;
    if (this.superseded(job)) return true;

    const key = ticketKey(repository.full_name, issue.number);
    const prior = jobs.scopeRequests.get(key);
    // A ticket is extended once. Whatever the restarted worker asks for after that is for a human, also the same paths again.
    const afterExtension = prior?.phase === 'extended' && prior.restartJobId === job.id;
    const replay =
      prior &&
      !afterExtension &&
      (prior.jobId === job.id ||
        (prior.paths.length === paths.length && prior.paths.every((path) => paths.includes(path))));
    const needsHuman = prior
      ? prior.phase !== 'blocked' && !replay
      : !config.splitLabel || !this.host.isPlannerLabel(config.splitLabel);
    job.scopeHandback = true;
    if (!prior) jobs.scopeRequests.set(key, { jobId: job.id, paths, phase: needsHuman ? 'blocked' : 'pending' });
    else if (needsHuman) jobs.scopeRequests.set(key, { ...prior, phase: 'blocked' });

    try {
      await jobs.persist(this.host.now());
    } catch (error) {
      this.host.logger.error('could not persist scope hand-back:', error.message);
      return true;
    }
    // Counted after the ledger write, so a failed write counts nothing; a replay or a repeated blocked report changes no phase and counts nothing.
    if (!prior) metrics.inc('forgehands_scope_requests_total', { outcome: needsHuman ? 'blocked' : 'requested' });
    else if (needsHuman) metrics.inc('forgehands_scope_requests_total', { outcome: 'blocked' });
    if (needsHuman)
      await this.host.markForHuman(
        job.event,
        'ForgeHands: a worker requested a change to the ticket file scope. Please review the request.',
        'scope_handback',
      );
    return true;
  }

  async roundFinding(job: Job, sha: string): Promise<Job['round_finding']> {
    const { forge, config } = this.host;
    const { repository, pull_request: pull, review } = job.event;
    if (
      !pull ||
      !config.forgeAccess ||
      review?.human ||
      (review?.commit && review.commit !== sha) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)
    )
      return;
    const routes = [...config.routes].filter(([, route]) => route.kind === 'ci_success');
    const identities = await Promise.all(
      routes.map(async ([label, route]) => ({
        label,
        login: await this.host.forgeLoginForToken(
          config.agentSecrets[route.forgejoTokenSecret ?? forgeTraits(config).tokenSecret],
        ),
      })),
    );
    // An unresolved identity could be another route for the same reviewer. Never guess a route.
    if (!identities.length || identities.some(({ login }) => !login)) return;
    const routeFor = (login: string | undefined) => {
      const matches = login ? identities.filter((entry) => entry.login === login.toLowerCase()) : [];
      return matches.length === 1 ? matches[0]!.label : undefined;
    };
    try {
      const candidates: {
        body: string;
        created: number;
        native: boolean;
        rejected: boolean;
        route: string | undefined;
        login: string;
        id?: number | string;
      }[] = [];
      if (!review && config.verdictSource !== 'review') {
        for (const comment of await forge.listComments(repository.full_name, pull.number, 100, 'pull')) {
          const login = comment.user?.login?.toLowerCase();
          if (!login || !identities.some((entry) => entry.login === login) || typeof comment.body !== 'string')
            continue;
          const verdict = /^## Verdict: (NOT OK|OK)\r?\nReviewed head: ([a-f0-9]{40}|[a-f0-9]{64})(?:\r?\n|$)/.exec(
            comment.body,
          );
          if (!verdict || verdict[2] !== sha) continue;
          candidates.push({
            body: comment.body,
            created: Date.parse(comment.created_at),
            native: false,
            rejected: verdict[1] === 'NOT OK',
            route: routeFor(login),
            login,
            id: comment.id,
          });
        }
      }
      if (config.verdictSource !== 'comment') {
        for (const item of await forge.listReviews(repository.full_name, pull.number)) {
          const login = item.user?.login?.toLowerCase();
          if (
            !login ||
            !identities.some((entry) => entry.login === login) ||
            item.commit_id !== sha ||
            item.dismissed ||
            item.stale ||
            (item.state !== 'APPROVED' && item.state !== 'REQUEST_CHANGES')
          )
            continue;
          candidates.push({
            body: item.body ?? '',
            created: Date.parse(item.submitted_at ?? ''),
            native: true,
            rejected: item.state === 'REQUEST_CHANGES',
            route: routeFor(login),
            login,
            id: item.id,
          });
        }
      }
      if (candidates.some(({ created }) => !Number.isFinite(created))) return;
      candidates.sort((a, b) => b.created - a.created);
      const triggered = review
        ? candidates.filter((item) => item.native && item.id !== undefined && String(item.id) === String(review.id))
        : [];
      if (
        review &&
        (triggered.length !== 1 || (review.reviewer && review.reviewer.toLowerCase() !== triggered[0]!.login))
      )
        return;
      const [latest, previous] = review ? candidates.filter((item) => item.login === triggered[0]!.login) : candidates;
      if (
        !latest?.rejected ||
        !latest.route ||
        latest.created === previous?.created ||
        (review && latest !== triggered[0])
      )
        return;
      const findings = parseReviewEvidence(latest.body).findings;
      if (findings.length !== 1) return;
      return { file: findings[0]!.file, title: findings[0]!.title, route: latest.route, reviewer: latest.login };
    } catch (error) {
      this.host.logger.error('could not read the triggering review for ' + job.key + ':', error.message);
    }
  }

  async roundRebuttal(job: Job): Promise<number | undefined> {
    const { repository, pull_request: pull } = job.event;
    const { forge, config } = this.host;
    const sha = job.round_start_head;
    if (
      !pull ||
      !sha ||
      !job.round_finding ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
      !job.started ||
      !job.finished ||
      !config.forgeAccess
    )
      return;
    // The forge client can authenticate only its own token. Do not guess who used a route-specific token.
    if (
      config.routes.get(job.label)?.forgejoTokenSecret ||
      config.agentSecrets[forgeTraits(config).tokenSecret] !== config.forgeAccess.token
    )
      return;
    try {
      const login = (await forge.agentLogin?.())?.toLowerCase();
      if (!login) return;
      const comments = await forge.listComments(repository.full_name, pull.number, 100, 'pull');
      for (const comment of comments) {
        const created = Date.parse(comment.created_at);
        if (
          !(created > job.started && created <= job.finished) ||
          comment.user?.login?.toLowerCase() !== login ||
          typeof comment.id !== 'number' ||
          !Number.isSafeInteger(comment.id) ||
          comment.id < 1 ||
          typeof comment.body !== 'string'
        )
          continue;
        const [title, head, finding, explanation, evidence] = comment.body.split(/\r?\n/);
        if (
          title !== 'No change needed' ||
          head !== 'Head: ' + sha ||
          !/^Finding: \S.{11,}$/.test(finding ?? '') ||
          !/^Explanation: \S.{11,}$/.test(explanation ?? '')
        )
          continue;
        const [submitted] = parseReviewEvidence('Blocking finding: ' + finding!.slice('Finding: '.length)).findings;
        if (!submitted || submitted.file !== job.round_finding.file || submitted.title !== job.round_finding.title)
          continue;
        if (
          /^Evidence: .*\b[\w./-]+\.[\w-]+:[1-9]\d*\b/.test(evidence ?? '') ||
          /^Evidence: `[^`\r\n]+` => \S.{7,}$/.test(evidence ?? '')
        )
          return comment.id;
      }
    } catch (error) {
      this.host.logger.error('could not read rebuttal for ' + job.key + ':', error.message);
    }
  }

  // A worker run on a ticket that ends as `finished` is not a delivery. A model that answers in words without a tool call can "finish" in a minute
  // with nothing done, and the ticket then waits for ever (several tickets did). A run on an issue (not a plan or an epic) must leave a pull request
  // from the branch ai/issue-<n> that was created or changed since the run started, or a comment on the issue written since then, or close the issue.
  // Otherwise the run is made once more; after the second empty run a human is called. Best effort: when the forge cannot be read nothing happens.
  async checkDelivery(job: Job): Promise<void> {
    // The trial is judged before the delivery check, which may queue the job again and clear its conversation. A confirmed clone handback inside
    // it has reopened the breaker by then, so the settle that follows finds no trial and cannot reopen it a second time as inconclusive.
    const conversation = job.conversation_id;
    const outcome = conversation && this.runsTrial(conversation) ? await this.trialOutcome(job) : null;
    await this.judgeDelivery(job);
    if (conversation && outcome && this.runsTrial(conversation)) await this.settleTrial(conversation, outcome);
  }

  // Is this conversation the admitted half-open trial? Any other run is no business of the breaker, so it costs no forge read.
  runsTrial(conversation: string | undefined): boolean {
    const trial = this.host.jobs.meta.clone_breaker?.trial;
    return Boolean(conversation) && trial?.conversation === conversation;
  }

  // How the trial run ended. Only a pull request that the agent changed since the run started proves that the run really checked out and
  // pushed: a comment, an older pull request or the delivery of another ticket does not, and neither does a read that fails.
  async trialOutcome(job: Job): Promise<CloneTrialOutcome> {
    if (job.result !== undefined && job.result !== 'finished') return 'failed';
    const event = job.event;
    if (!this.host.config.forgeAccess || !event || !job.started) return 'inconclusive';
    const repository = event.repository.full_name;
    try {
      const login = (await this.host.forge.agentLogin?.())?.toLowerCase();
      if (!login) return 'inconclusive';
      let pulls: PullRequest[];
      if (event.pull_request) {
        const own = await this.host.forge.getPull(repository, event.pull_request.number);
        pulls = own?.number === event.pull_request.number ? [own] : [];
      } else {
        const branch = agentBranch(event.issue.number);
        const listed = await this.host.forge.listPulls(repository, { state: 'all', limit: 50, sort: 'recentupdate' });
        pulls = (Array.isArray(listed) ? listed : []).filter((pr) => pullBranch(pr) === branch);
      }
      const pushed = pulls.some(
        (pr) =>
          verifiedSameRepository(pr, repository) &&
          Date.parse(pr.updated_at) >= job.started! &&
          (pr.user?.login ?? pr.user?.username)?.toLowerCase() === login,
      );
      return pushed ? 'checkout' : 'inconclusive';
    } catch (error) {
      this.host.logger.error(
        'could not read what ' + job.key + ' pushed, the clone trial stays inconclusive:',
        error.message,
      );
      return 'inconclusive';
    }
  }

  private async settleTrial(conversation: string, outcome: CloneTrialOutcome): Promise<void> {
    try {
      await this.host.settleCloneTrial(conversation, outcome);
    } catch (error) {
      this.host.logger.error('could not settle the clone trial:', error.message);
    }
  }

  private async judgeDelivery(job: Job): Promise<void> {
    const event = job.event;
    if (!this.host.config.forgeAccess || !event || event.pull_request || event.type === 'epic.done' || !job.started)
      return;
    if (
      this.host.config.epicLabels.has(job.label) ||
      (event.issue.labels || []).some((name) => this.host.config.epicLabels.has(name))
    )
      return;
    try {
      const since = job.started - 60000;
      const repository = event.repository.full_name;
      const issue = await this.host.forge.getIssue(repository, event.issue.number);
      // A ticket that is closed (by the run, or by a person) is delivered: a comment on its parent is then the report, see parentComment below.
      if (!issue || issue.state !== 'open') return;
      const branch = agentBranch(event.issue.number);
      const pulls = await this.host.forge.listPulls(repository, { state: 'all', limit: 50, sort: 'recentupdate' });
      const recentPulls = pulls.filter(
        (pr) => sameRepository(pr, repository) && pullBranch(pr) === branch && Date.parse(pr.updated_at) >= since,
      );
      const baselinePull = job.scope_launch?.issue_baseline?.pull;
      // Preserve ordinary takeovers and deliveries; only a verified old head might have moved its timestamp
      // because the worker commented rather than pushed. The detector rechecks the full baseline before accepting.
      if (
        recentPulls.some(
          (pr) =>
            !baselinePull ||
            pr.number !== baselinePull.pullNumber ||
            pr.head?.sha !== baselinePull.head ||
            !verifiedSameRepository(pr, repository),
        )
      )
        return;
      // A confirmed clone failure is no delivery to judge: the job waits for a later attempt instead of being run once more or escalated (clone-handback.ts).
      if (this.superseded(job)) return;
      const reads = this.commentReads(event);
      if (await this.cloneHandback(job, { pulls, reads })) return;
      // A need only the operator can meet, with an operator ticket this ticket depends on: the ticket waits, and that is no failed delivery.
      const prerequisites = await this.host.operatorDependencies(repository, event.issue.number);
      if (prerequisites.length) {
        await this.host.waitForOperator(job, prerequisites);
        return;
      }
      // With no single Files section, the report cannot be applied; keep the existing delivery reads.
      if (
        typeof issue.body === 'string' &&
        extendScopeFiles(issue.body, []) !== null &&
        (await this.handleScopeHandback(job))
      )
        return;
      if (recentPulls.length) return;
      const comments = await reads.comments(event.issue.number);
      // A comment since the run began is a delivery, unless it hands the ticket back: "done, but nothing pushed" or a blocker (see handback.ts).
      const written = comments.filter((comment) => Date.parse(comment.created_at) >= since);
      const handback = written.length ? handbackOf(written) : null;
      if (written.length && !handback) return;
      if (this.superseded(job)) return;
      if (handback) {
        await this.host.handback.handle(job, handback.kind, handback.text);
        return;
      }
      // A comment on the parent (the issue this one blocks) is no delivery while this ticket is open: the ticket has no pull request and is not
      // closed. It is a hand-back like a comment on the ticket itself: a blocker is escalated, anything else is asked for the push first.
      const parent = await this.parentComment(event, since, reads);
      if (this.superseded(job)) return;
      if (parent) {
        this.host.logger.error(
          repository +
            '#' +
            event.issue.number +
            ': the run commented on #' +
            parent.number +
            ' and left the ticket open, a hand-back',
        );
        await this.host.handback.handle(
          job,
          classifyHandback(parent.text) === 'blocker' ? 'blocker' : 'pushed_nothing',
          parent.text,
        );
        return;
      }
      if (!job.delivery_retry) {
        Object.assign(job, {
          status: 'queued',
          delivery_retry: 1,
          started: undefined,
          conversation_id: undefined,
          finished: undefined,
          result: undefined,
        });
        this.host.logger.error(job.key + ' finished without a pull request or a comment, running it once more');
        return;
      }
      if (this.escalateDelivery(job)) return;
      Object.assign(job, { status: 'failed', result: 'no_delivery' });
      this.host.runWatcher.tierRunEnded(job, 'no_delivery');
      await this.host.runWatcher.reportFailure(job, 'no_delivery');
    } catch (error) {
      this.host.logger.error('could not check what ' + job.key + ' delivered:', error.message);
    }
  }

  // Keep these reads local to one completion, including failures, so both checks judge the same comments.
  private commentReads(event: ForgeEvent): CommentReads {
    const { forge } = this.host;
    const repository = event.repository.full_name;
    const comments = new Map<number, Promise<Comment[]>>();
    let login: Promise<string | null> | undefined;
    let parents: Promise<Issue[]> | undefined;
    return {
      login: () => (login ??= forge.agentLogin?.() ?? Promise.resolve(null)),
      parents: () => (parents ??= forge.blocks(repository, event.issue.number)),
      comments: (number) => {
        const read = comments.get(number) ?? forge.listComments(repository, number, 50);
        comments.set(number, read);
        return read;
      },
    };
  }

  // A clone failure is reported back in a comment (clone-handback.ts). A fresh, attributable report counts toward the breaker once and sends the job
  // back to the queue for a later attempt, without touching its attempts, escalation or labels; when nothing confirms, the ordinary flow runs.
  async cloneHandback(job: Job, delivery?: { pulls: PullRequest[]; reads: CommentReads }): Promise<boolean> {
    const event = job.event;
    if (!this.host.config.forgeAccess || !event || !job.started) return false;
    const now = this.host.now();
    const runStarted = job.started;
    const repository = event.repository.full_name;
    const issue = event.issue.number;
    const conversation = String(job.conversation_id ?? '');
    const reads = delivery?.reads ?? this.commentReads(event);
    let pulls = delivery?.pulls;
    let agentLogin: string | null;
    try {
      // A PR run already knows which request to inspect; don't look up its identity or comment history when the request cannot be read.
      if (event.pull_request && !delivery) {
        const pull = await this.host.forge.getPull(repository, event.pull_request.number);
        if (pull?.number !== event.pull_request.number) return false;
        pulls = [pull];
      }
      agentLogin = await reads.login();
      if (!agentLogin) return false;
      if (!delivery && !(await this.host.forge.getIssue(repository, issue))) return false;
    } catch (error) {
      this.host.logger.error('could not read the identity of ' + job.key + ', no clone handback:', error.message);
      return false;
    }
    // A comment on the parent is visible to every ticket under it: only the runs that shared the window can make an unattributed one unambiguous.
    const concurrentRuns = this.host.jobs
      .list(true)
      .filter(
        (other) =>
          other !== job &&
          other.started !== undefined &&
          other.started <= now &&
          (other.finished ?? Infinity) >= runStarted,
      ).length;
    const candidates: {
      scope: 'ticket' | 'pull_request' | 'parent';
      issue: number;
      concurrentRuns?: number;
      comments: Comment[];
    }[] = [];
    try {
      const comments = await reads.comments(issue);
      candidates.push({ scope: 'ticket', issue, comments });
    } catch (error) {
      this.host.logger.error('could not read the comments of #' + issue + ':', error.message);
    }
    try {
      const branch = agentBranch(issue);
      pulls ??= await this.host.forge.listPulls(repository, { state: 'all', limit: 50, sort: 'recentupdate' });
      const pull = (Array.isArray(pulls) ? pulls : []).find(
        (pr) => verifiedSameRepository(pr, repository) && pullBranch(pr) === branch,
      );
      if (pull) {
        const comments = await reads.comments(pull.number);
        candidates.push({ scope: 'pull_request', issue, comments });
      }
    } catch (error) {
      this.host.logger.error('could not read the pull request of #' + issue + ':', error.message);
    }
    try {
      const parents = await reads.parents();
      for (const parent of Array.isArray(parents) ? parents : []) {
        try {
          const comments = await reads.comments(parent.number);
          candidates.push({ scope: 'parent', issue, concurrentRuns, comments });
        } catch (error) {
          this.host.logger.error('could not read the comments of #' + parent.number + ':', error.message);
        }
      }
    } catch (error) {
      this.host.logger.error('could not read what #' + issue + ' blocks:', error.message);
    }
    // The reads take a while: a fresh run queued meanwhile takes over, so nothing here may requeue or escalate the old one.
    if (this.superseded(job)) return true;
    for (const candidate of candidates) {
      for (const comment of Array.isArray(candidate.comments) ? candidate.comments : []) {
        const report = classifyCloneHandback({
          comment: { login: comment.user?.login, created_at: comment.created_at, body: comment.body },
          agentLogin,
          runStarted,
          now,
          repository,
          issue,
          conversation,
          scope: candidate.scope,
          concurrentRuns: candidate.concurrentRuns,
        });
        if (!report) continue;
        try {
          await this.host.reportCloneFailure(report, repository);
        } catch (error) {
          this.host.logger.error('could not report the clone failure of ' + job.key + ':', error.message);
        }
        if (this.superseded(job)) return true;
        if (!(await retryInfra(this.host, job, 'clone', now))) return false;
        this.host.logger.error(
          repository + '#' + issue + ': a confirmed clone failure (' + report.class + '), the job is queued again',
        );
        return true;
      }
    }
    return false;
  }

  // A label set while the ended run was being looked at (the forge reads above take a while) has queued a fresh run of the same ticket. That run
  // takes over: running the old one once more, escalating it or calling a human would put two agents on one branch.
  superseded(job: Job): boolean {
    const other = this.host.jobs.activeByKey(job.key);
    if (!other || other === job) return false;
    this.host.logger.error(job.key + ': a fresh run was queued while the last one was looked at, it takes over');
    return true;
  }

  // The second empty run of an issue whose route has escalate_to starts once more on the profile of that route (FAILURE_ESCALATE), on the same
  // ticket: a fresh run, `escalated` and `escalated_after` no_delivery. It is counted as the escalation and the target's tier like any escalated
  // run. The escalated run keeps delivery_retry, so when it also ends empty the human is called at once (no third run). Returns true when queued.
  escalateDelivery(job: Job): boolean {
    // The route the ticket was started with (job.label): a run on the fallback route (job.fell_back) escalates like any other.
    const route = routeWithin(this.host.config, job.event.repository.full_name, this.host.config.routes.get(job.label));
    if (!this.host.config.failureEscalate || !route?.escalateTo || job.escalated) return false;
    Object.assign(job, {
      status: 'queued',
      escalated: true,
      failure_escalation: true,
      escalated_after: 'no_delivery',
      started: undefined,
      conversation_id: undefined,
      finished: undefined,
      result: undefined,
    });
    metrics.inc('forgehands_failure_escalations_total');
    this.host.logger.error(job.key + ': no delivery twice, starting once more on ' + route.escalateTo);
    return true;
  }

  // The newest comment of the agent since the run began on a parent (an issue this one blocks), with the parent's number, or null. A read that fails
  // counts as no comment: an unknown answer never reads as delivered.
  async parentComment(
    event: ForgeEvent,
    since: number,
    reads: CommentReads,
  ): Promise<{ number: number; text: string } | null> {
    let login: string | null;
    let parents: Issue[];
    try {
      login = await reads.login();
      if (!login) return null;
      parents = await reads.parents();
    } catch (error) {
      this.host.logger.error('could not read what #' + event.issue.number + ' blocks:', error.message);
      return null;
    }
    for (const parent of Array.isArray(parents) ? parents : []) {
      try {
        const comments = await reads.comments(parent.number);
        const own = comments.filter(
          (comment) =>
            String(comment.user?.login || '').toLowerCase() === login && Date.parse(comment.created_at) >= since,
        );
        if (own.length)
          return {
            number: parent.number,
            text: String(own.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0].body ?? ''),
          };
      } catch (error) {
        this.host.logger.error('could not read the comments of #' + parent.number + ':', error.message);
      }
    }
    return null;
  }

  private async hasFreshVerdict(job: Job): Promise<boolean> {
    const { forge, config } = this.host;
    const { repository, pull_request: pull, ci } = job.event;
    const repo = repository.full_name;
    const number = pull!.number;
    const login = job.same_head_reviewer;
    const sha = ci!.commit_sha;
    if (!login || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return false;
    const fresh = (timestamp: string | undefined) =>
      Boolean(
        job.started &&
          job.finished &&
          Date.parse(timestamp ?? '') > job.started &&
          Date.parse(timestamp ?? '') <= job.finished,
      );
    if (config.verdictSource !== 'review') {
      const comments = await forge.listComments(repo, number, 100, 'pull');
      if (
        comments.some(
          (comment) =>
            fresh(comment.created_at) &&
            comment.user?.login?.toLowerCase() === login &&
            typeof comment.body === 'string' &&
            comment.body.length >= config.minReviewChars &&
            /^## Verdict: (?:NOT OK|OK)\r?\nReviewed head: ([a-f0-9]{40}|[a-f0-9]{64})(?:\r?\n|$)/.exec(
              comment.body,
            )?.[1] === sha,
        )
      )
        return true;
    }
    if (config.verdictSource !== 'comment') {
      const reviews = await forge.listReviews(repo, number);
      if (
        reviews.some(
          (review) =>
            fresh(review.submitted_at) &&
            review.user?.login?.toLowerCase() === login &&
            !review.dismissed &&
            !review.stale &&
            review.commit_id === ci!.commit_sha &&
            (review.state === 'APPROVED' || review.state === 'REQUEST_CHANGES'),
        )
      )
        return true;
    }
    return false;
  }

  // A review run that ended without a verdict (neither the approval nor the changes label) would leave the pull request standing
  // for ever, green and unseen. Unless it moved on meanwhile, run it once more; after the second miss hand it to a human.
  async checkVerdict(job: Job): Promise<void> {
    const event = job.event;
    const attemptKey = job.key;
    const attemptConversation = job.conversation_id;
    if (job.infra_kind === 'clone' && job.status === 'queued') return;
    if (!this.host.config.forgeAccess || !event?.pull_request || !event.ci) return;
    try {
      const pr = await this.host.forge.getPull(event.repository.full_name, event.pull_request.number);
      if (!pr || pr.state !== 'open' || pr.merged || (pr.head?.sha && pr.head.sha !== event.ci.commit_sha)) return;
      const names = (pr.labels || []).map((label: Json) => label.name);
      const { approvedLabel, changesLabel, blockedLabel } = this.host.config;
      const found = (
        [
          [approvedLabel, 'approved'],
          [changesLabel, 'changes_requested'],
          [blockedLabel, 'blocked'],
        ] as const
      ).filter(([label]) => names.includes(label));
      if (found.length === 1 && !event.same_head_review && this.host.config.verdictSource !== 'review') {
        await this.recordVerdict(attemptKey, attemptConversation, found[0][1]);
      }
      // No worker fixes a bot's pull request (BOT_FIX_ROUNDS is 0): a review that asks for changes hands it to a human, as the reviewer should have.
      if (
        event.bot &&
        !this.host.config.botFixRounds &&
        names.includes(this.host.config.changesLabel) &&
        ![this.host.config.approvedLabel, this.host.config.blockedLabel].some((name) => names.includes(name))
      ) {
        await this.host.markForHuman(
          event,
          'ForgeHands: the review of commit ' +
            event.ci.commit_sha.slice(0, 8) +
            ' asks for changes to this dependency update, and no worker fixes bot pull requests. A human has to look at it.',
          'bot_pull_request',
        );
        return;
      }
      if (event.same_head_review) {
        if (names.includes(this.host.config.blockedLabel)) return;
        if (await this.hasFreshVerdict(job)) return;
      } else {
        if (
          [this.host.config.approvedLabel, this.host.config.changesLabel, this.host.config.blockedLabel].some((name) =>
            names.includes(name),
          ) &&
          this.host.config.verdictSource !== 'review'
        )
          return;
        // Native reviews: any approval or request for changes on the head commit is a verdict (the webhook of the review does the rest).
        if (
          this.host.config.verdictSource !== 'comment' &&
          (
            await this.host.merger.nativeReviews(
              event.repository.full_name,
              event.pull_request.number,
              event.ci.commit_sha,
            )
          ).any
        )
          return;
        if (this.host.config.verdictSource === 'review' && names.includes(this.host.config.blockedLabel)) return;
      }
      // The first time, review once more: such a run mostly ends early (a blind command, a spent iteration budget), not for good.
      if (!event.same_head_review && !job.verdict_retry) {
        if (found.length <= 1) await this.recordVerdict(attemptKey, attemptConversation, 'no_verdict');
        Object.assign(job, {
          status: 'queued',
          verdict_retry: 1,
          started: undefined,
          conversation_id: undefined,
          finished: undefined,
          result: undefined,
        });
        this.host.logger.error('review ' + job.key + ' ended without a verdict, running it once more');
        return;
      }
      if (found.length <= 1) await this.recordVerdict(attemptKey, attemptConversation, 'no_verdict');
      await this.host.markForHuman(
        event,
        'ForgeHands: the review of commit ' +
          event.ci.commit_sha.slice(0, 8) +
          (event.same_head_review ? ' ended without a fresh verdict (' : ' ended twice without a verdict (') +
          (this.host.config.verdictSource === 'review'
            ? 'no approving or rejecting review'
            : 'no ' + this.host.config.approvedLabel + ' and no ' + this.host.config.changesLabel) +
          '). A human has to look at this pull request, or push a commit to start the review again.',
        'no_verdict',
      );
    } catch (error) {
      this.host.logger.error('could not check the verdict of #' + event.pull_request.number + ':', error.message);
    }
  }

  private async recordVerdict(
    key: string,
    conversationId: string | undefined,
    reviewVerdict: NonNullable<AttemptRecord['reviewVerdict']>,
  ): Promise<void> {
    if (!conversationId) return;
    try {
      this.host.jobs.updateAttempt(key, conversationId, { reviewVerdict });
      await this.host.jobs.persist(this.host.now());
    } catch (error) {
      this.host.logger.error('could not record the verdict of ' + key + ':', error.message);
    }
  }
}
