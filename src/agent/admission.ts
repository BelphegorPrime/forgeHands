import type { Forge } from '../forge/index.ts';
import { ticketBaseFromBody } from '../release/hotfix/base.ts';
import { RELEASE_PLAN_AGENT_LABEL } from '../release/plan-agent.ts';
import type { AuditOutcome, AuditReasonCode } from '../store/audit.ts';
import type { JobLedger } from '../store/jobs.ts';
import {
  type DirectConfig,
  type ForgeEvent,
  type Job,
  type Logger,
  REVIEW_ESCALATE_LABEL,
  type RouteKind,
} from '../types.ts';
import { prKey } from '../utils/keys.ts';
import { isOperatorTicket } from './operator.ts';
import { admittedReleases } from './release-flow.ts';
import { factoryOf } from '../runtime/config/factory-profiles.ts';
import { rootNumber } from './root-age.ts';
import { ROUND_KINDS } from './run-states.ts';

// The places a second pull request, an issue or a commit may take: the admission of one event under one route. It decides whether a run is
// queued, deferred or refused, and says why in the audit log. Everything it asks of the dispatcher comes through this host.
export type OpenDependencies = number[] & { local?: number[] };

export interface AdmissionHost {
  config(): DirectConfig;
  jobs(): JobLedger;
  forge(): Forge;
  now(): number;
  logger(): Logger;
  issueKey(event: ForgeEvent): string;
  auditDelivery(
    event: ForgeEvent,
    type: 'issue' | 'route',
    outcome: AuditOutcome,
    reasonCode: AuditReasonCode,
    routeLabel?: string,
  ): void;
  pickLabel(event: ForgeEvent): string | undefined;
  humanTookOver(event: ForgeEvent): Promise<void>;
  holdsCiOutcome(job: Job, event: ForgeEvent): boolean;
  isStale(event: ForgeEvent): Promise<boolean>;
  commitGreen(event: ForgeEvent): Promise<boolean>;
  commitRecovered(event: ForgeEvent): Promise<boolean>;
  handleCiInfrastructure(event: ForgeEvent): Promise<{ status: string } | null>;
  usedFor(event: ForgeEvent, kind: RouteKind | undefined): number;
  limitFor(event: ForgeEvent, kind: RouteKind | undefined): number;
  roundsUsedUp(event: ForgeEvent, limitName?: 'CONFLICT_ROUNDS' | 'MAX_ROUNDS', onMarked?: () => void): Promise<void>;
  preflightRejects(event: ForgeEvent, label: string): Promise<boolean>;
  isPlannerLabel(label: string): boolean;
  openDependencies(event: ForgeEvent, number: number): Promise<OpenDependencies>;
  endOriginalPull(event: ForgeEvent, label: string): Promise<void>;
  rememberOrigin(job: Job): void;
  sameHeadReviewEligible(event: ForgeEvent): Promise<boolean>;
  startSecurityReview(event: ForgeEvent): Promise<void>;
  reportDocumentationDrift(event: ForgeEvent, pins?: Job['checks']): Promise<void>;
  clearApproval(event: ForgeEvent): Promise<void>;
  tick(): Promise<void>;
  onOperatorTicket(event: ForgeEvent): Promise<{ status: string }>;
  onMainFailure(event: ForgeEvent): Promise<{ status: string }>;
  isHumanReviewAction(event: ForgeEvent): boolean;
  startChangesRound(event: ForgeEvent): Promise<string>;
  reportMerge(repository: string, number: number, outcome: string, sha: string | null): void;
}

export class Admission {
  host: AdmissionHost;

  constructor(host: AdmissionHost) {
    this.host = host;
  }

  async enqueue(input: ForgeEvent, { wake = true } = {}): Promise<{ status: string }> {
    if (input.type === 'release.plan.requested' || input.label?.toLowerCase() === RELEASE_PLAN_AGENT_LABEL)
      return { status: 'ignored' };
    // A scope approval marker is internal too: an inbound event never carries one, so it cannot start a scope decision run.
    const { native_label_added: _proof, scopeApproval: _scope, ...event } = input;
    // An operator ticket starts no run, whatever route label it also carries (see agent/operator.ts).
    if (isOperatorTicket(event, this.host.config())) return this.host.onOperatorTicket(event);
    if (event.type === 'ci.main_failure') return this.host.onMainFailure(event);
    if (event.type !== 'ci.success') {
      const label = this.host.pickLabel(event);
      const human = this.host.isHumanReviewAction(event);
      if (event.pull_request && event.type === 'pull_request.labeled') {
        if (
          event.label === REVIEW_ESCALATE_LABEL ||
          (!human &&
            event.issue.labels.includes(REVIEW_ESCALATE_LABEL) &&
            (label !== this.host.config().changesLabel || (event.label_event && !event.previous_labels)))
        ) {
          if (human) await this.host.humanTookOver(event);
          return { status: 'review_escalated' };
        }
        if (
          !label &&
          human &&
          this.host.jobs().reviewRounds.has(prKey(event.repository.full_name, event.pull_request.number))
        ) {
          await this.host.humanTookOver(event);
        }
      }
      const result =
        event.type === 'pull_request.labeled' &&
        event.pull_request &&
        !event.bot &&
        label === this.host.config().changesLabel
          ? { status: await this.host.startChangesRound(event) }
          : await this.enqueueOne(event, { wake });
      // An approval label on a pull request that did not start the merge (the event was taken for a round, or it was a duplicate): said once, so that
      // a silent drop shows in the log and on the status page. A label change that adds the approval reaches approve() (see normalizePullRequest).
      if (
        event.type === 'pull_request.labeled' &&
        event.pull_request &&
        !event.ci &&
        event.issue.labels.includes(this.host.config().approvedLabel)
      ) {
        this.host.reportMerge(
          event.repository.full_name,
          event.pull_request.number,
          result.status === 'queued' ? 'round_started' : result.status,
          null,
        );
      }
      return result;
    }
    const labels = [...this.host.config().routes]
      .filter(([, entry]) => entry.kind === 'ci_success')
      .map(([label]) => label);
    const results: { status: string }[] = [];
    for (const label of labels) results.push(await this.enqueueOne({ ...event, label }));
    return (
      results.find((result) => result.status === 'queued') ??
      results.find((result) => result.status === 'deferred') ??
      results[0] ?? { status: 'duplicate_job' }
    );
  }

  async enqueueOne(event: ForgeEvent, { wake = true } = {}): Promise<{ status: string }> {
    this.host.auditDelivery(event, 'issue', 'observed', 'observed');
    const authorization = admittedReleases.get(event);
    if (!authorization && event.label && this.host.config().routes.get(event.label)?.kind === 'release')
      return { status: 'release_not_admitted' };
    const label = authorization?.label ?? this.host.pickLabel(event);
    if (!label) {
      this.host.auditDelivery(event, 'route', 'rejected', 'policy');
      return { status: 'duplicate_job' };
    }
    const route = this.host.config().routes.get(label);
    if (!route) throw new Error('no route for label ' + label);
    if (route.kind === 'release_plan') return { status: 'ignored' };
    if ((route.kind === 'release') !== Boolean(authorization)) return { status: 'release_not_admitted' };
    await this.host.humanTookOver(event);
    // A body edit asks for a second review of the same head, which the one-job-per-commit rule would drop.
    const key = event.same_head_review
      ? this.host.issueKey(event) + ':same-head-review:' + event.pull_request!.number + ':' + event.ci!.commit_sha
      : this.host.issueKey(event) +
        ':' +
        label +
        (event.ci ? ':' + event.ci.commit_sha.slice(0, 8) : '') +
        (event.rereview ? ':rereview' : '');
    if (
      event.ci
        ? this.host
            .jobs()
            .list()
            .some((job) => job.key === key)
        : this.host.jobs().activeByKey(key)
    ) {
      this.host.auditDelivery(event, 'route', 'rejected', 'policy', label);
      return { status: 'duplicate_job' };
    }
    const kind = route.kind;
    if (
      kind !== 'release' &&
      this.host.config().epicLabels.has(label) &&
      !event.pull_request &&
      !event.ci &&
      !event.plan_answer &&
      !event.revert_retry &&
      event.type.startsWith('issues.')
    )
      await this.host.endOriginalPull(event, label);
    // A pull request's job carries the base the forge reports for it, read now and stored with the job (a deferred one too). An unreadable target
    // refuses it, the way a ticket's unconfirmed Base does; the ticket's own Base line never applies to a pull request.
    let baseBranch: string | undefined;
    if (event.pull_request && kind !== 'release' && !this.host.isPlannerLabel(label)) {
      const resolved = await this.resolvePullBase(event);
      if (resolved.kind === 'refused') {
        this.host.auditDelivery(event, 'route', 'rejected', resolved.reasonCode, label);
        return { status: resolved.status };
      }
      baseBranch = resolved.branch;
    }
    if (event.ci) {
      // While an agent still works on the issue (it will push again) the outcome is not acted on, but kept: it is looked at again
      // when that run ends (see releaseDeferred), because CI often finishes seconds before the agent's last step.
      const base = this.host.issueKey(event) + ':';
      if (
        this.host
          .jobs()
          .list(true)
          .some((job) => job.key.startsWith(base) && this.host.holdsCiOutcome(job, event))
      ) {
        if (event.same_head_review) return { status: 'busy' };
        const deferred = this.host.jobs().add({
          key,
          label,
          event: { ...event, label },
          status: 'waiting',
          waiting_for_run: true,
          ...(baseBranch ? { base_branch: baseBranch } : {}),
          ...this.pinnedChecks(event, kind),
          created: this.host.now(),
        });
        this.host.rememberOrigin(deferred);
        this.host.auditDelivery(event, 'route', 'accepted', 'accepted', label);
        try {
          await this.host.jobs().persist(this.host.now());
        } catch (error) {
          this.host.jobs().remove(deferred.id);
          throw error;
        }
        return { status: 'deferred' };
      }
      // A commit that is no longer the head of the pull request says nothing (the run was replaced by a newer push).
      if (await this.host.isStale(event)) return { status: 'stale_run' };
    }
    if (kind === 'ci_success' && !(await this.host.commitGreen(event))) return { status: 'ci_not_green' };
    // A run killed from outside is reported as failure; if the commit is pending or green again there is nothing to fix.
    if (kind === 'ci_failure' && (await this.host.commitRecovered(event))) return { status: 'ci_not_red' };
    // A red run whose checks failed on a timeout or a runner error says nothing about the code: rerun it a bounded number of times, then hand over once.
    if (kind === 'ci_failure') {
      const handled = await this.host.handleCiInfrastructure(event);
      if (handled) return handled;
    }
    if (
      event.pull_request &&
      ROUND_KINDS.has(kind) &&
      this.host.usedFor(event, kind) >= this.host.limitFor(event, kind)
    ) {
      await this.host.roundsUsedUp(event, kind === 'conflict' ? 'CONFLICT_ROUNDS' : 'MAX_ROUNDS');
      return { status: 'rounds_exceeded' };
    }
    // A worker's ticket that breaks the pre-flight rules starts no run (src/agent/preflight.ts). Planners and pull requests are not checked.
    if (
      !event.pull_request &&
      kind === 'issue' &&
      !this.host.isPlannerLabel(label) &&
      (await this.host.preflightRejects(event, label))
    )
      return { status: 'ticket_rejected' };
    // The branch a worker's ticket is for is resolved here, before any job is stored, so a queued or waiting job keeps the branch it was admitted on.
    if (!event.pull_request && kind === 'issue' && !this.host.isPlannerLabel(label)) {
      const resolved = await this.resolveWorkerBase(event);
      if (resolved.kind === 'refused') {
        this.host.auditDelivery(event, 'route', 'rejected', resolved.reasonCode, label);
        return { status: resolved.status };
      }
      baseBranch = resolved.branch;
    }
    // An issue that depends on open issues waits until the last of them closes (Forgejo's issue dependencies).
    const open =
      !event.pull_request && kind === 'issue' ? await this.host.openDependencies(event, event.issue.number) : [];
    const root =
      !event.pull_request && !event.ci
        ? await rootNumber(
            this.host.forge(),
            event.repository.full_name,
            event.issue.number,
            event.issue.body,
            this.host.logger(),
          )
        : event.issue.number;
    if (
      event.same_head_review &&
      (!(await this.host.sameHeadReviewEligible(event)) ||
        this.host
          .jobs()
          .list()
          .some((job) => job.key === key))
    ) {
      this.host.auditDelivery(event, 'route', 'rejected', 'policy', label);
      return { status: 'ineligible' };
    }
    // A label webhook and an internally scheduled issue can both pass the first check while the forge reads are in flight.
    if (!event.ci && this.host.jobs().activeByKey(key)) {
      this.host.auditDelivery(event, 'route', 'rejected', 'policy', label);
      return { status: 'duplicate_job' };
    }
    const job = this.host.jobs().add({
      key,
      label,
      event: { ...event, label },
      status: open.length ? 'waiting' : 'queued',
      ...(authorization ? { releaseAuthorization: authorization, heldRelease: true as const } : {}),
      ...(open.length ? { waiting_for: [...open], waiting_for_local: open.local ?? [] } : {}),
      ...(baseBranch ? { base_branch: baseBranch } : {}),
      ...(root !== event.issue.number ? { root } : {}),
      ...this.pinnedChecks(event, kind),
      created: this.host.now(),
    });
    this.host.rememberOrigin(job);
    this.host.auditDelivery(event, 'route', 'accepted', 'accepted', label);
    try {
      await this.host.jobs().persist(this.host.now());
    } catch (error) {
      this.host.jobs().remove(job.id); // not durable: the retried delivery must be able to enqueue it again
      throw error;
    }
    if (open.length) return { status: 'waiting' };
    // The earlier approval does not cover what this run will push or review.
    if (event.pull_request) await this.host.clearApproval(event);
    if (kind === 'ci_success') {
      await this.host.startSecurityReview(event);
      await this.host.reportDocumentationDrift(event, job.checks);
    }
    if (wake) this.host.tick().catch((error) => this.host.logger().error('dispatch failed:', error.message));
    return { status: 'queued' };
  }

  // The review of a green commit keeps the checks its factory profile selects as they are now. It may wait for a run or across a restart,
  // and must not run another version of a check than the one it was admitted with.
  private pinnedChecks(event: ForgeEvent, kind: string | undefined): Pick<Job, 'checks'> {
    if (kind !== 'ci_success') return {};
    const checks = factoryOf(this.host.config().factoryProfiles, event.repository.full_name)?.checks;
    return checks?.length ? { checks: structuredClone(checks) } : {};
  }

  // A worker's ticket runs on the branch its Base line names, or on the default branch when it names none. A Base the forge cannot confirm
  // refuses the ticket, because a run would check out a branch nobody verified.
  private async resolveWorkerBase(
    event: ForgeEvent,
  ): Promise<{ kind: 'ok'; branch: string } | { kind: 'refused'; status: string; reasonCode: AuditReasonCode }> {
    const directive = ticketBaseFromBody(event.issue.body);
    if (directive.kind === 'invalid') return { kind: 'refused', status: 'base_invalid', reasonCode: 'policy' };
    if (directive.kind === 'absent') {
      const branch = event.repository.default_branch;
      return branch ? { kind: 'ok', branch } : { kind: 'refused', status: 'base_unavailable', reasonCode: 'unknown' };
    }
    let tip: string | null = null;
    try {
      tip = await this.host.forge().branchTip(event.repository.full_name, directive.branch);
    } catch (error) {
      this.host
        .logger()
        .error('could not read the Base branch of #' + event.issue.number + ':', (error as Error)?.message);
    }
    return tip
      ? { kind: 'ok', branch: directive.branch }
      : { kind: 'refused', status: 'base_unavailable', reasonCode: 'unknown' };
  }

  // A pull request's base is the target the forge reports for it. The default branch is never put in its place: a pull request on a release
  // branch run against the default branch would be reviewed and rebased against the wrong code.
  private async resolvePullBase(
    event: ForgeEvent,
  ): Promise<{ kind: 'ok'; branch: string } | { kind: 'refused'; status: string; reasonCode: AuditReasonCode }> {
    const number = event.pull_request!.number;
    let branch: string | undefined;
    try {
      const pull = await this.host.forge().getPull(event.repository.full_name, number);
      const ref = pull?.base?.ref;
      branch = typeof ref === 'string' && ref ? ref : undefined;
    } catch (error) {
      this.host.logger().error('could not read the base of #' + number + ':', (error as Error)?.message);
    }
    return branch ? { kind: 'ok', branch } : { kind: 'refused', status: 'base_unavailable', reasonCode: 'unknown' };
  }
}
