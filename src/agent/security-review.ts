// The security review (a route of kind sensitive_review): a green commit that touches a protected path gets a second, read-only review.
import type { JobLedger } from '../store/jobs.ts';
import type { Forge, PullRequest } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Json, Logger, MergeRule } from '../types.ts';
import { requiresSecurityReview } from './factory-routes.ts';
import type { Merger } from './merge.ts';
import { evaluatePullRisk } from './risk-assessment.ts';
import { riskEvidenceLine } from './risk-review-line.ts';

// What SecurityReview reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. Read through the host on every call,
// so that a test that swaps the config or a fake keeps working.
export interface SecurityReviewHost {
  config: DirectConfig;
  forge: Forge;
  jobs: JobLedger;
  logger: Logger;
  now: () => number;
  issueKey(event: ForgeEvent): string;
  merger: Pick<Merger, 'changedFiles' | 'handle' | 'reviewOf' | 'riskSecurityReview' | 'securityReview'>;
}

export class SecurityReview {
  host: SecurityReviewHost;

  constructor(host: SecurityReviewHost) {
    this.host = host;
  }

  // A green commit of a pull request that changes a protected path (the deny list of the merge policy of its repository) also gets a
  // security review, once per commit, when a route of kind sensitive_review exists. It is advisory: no label, no round, no merge. A factory
  // profile with `security_review` asks for one whatever the commit changes, and then the merge waits for it (see Merger.factoryRefusal).
  async startSecurityReview(event: ForgeEvent): Promise<void> {
    const route = [...this.host.config.routes].find(([, entry]) => entry.kind === 'sensitive_review')?.[0];
    if (!route || !event.pull_request || !event.ci || !this.host.config.forgeAccess) return;
    const policy = this.host.config.mergePolicy.get(event.repository.full_name.toLowerCase());
    const required = requiresSecurityReview(this.host.config, event.repository.full_name);
    if (!policy && !required) return;
    await this.startLegacyReview(event, route, policy?.deny ?? [], required);
    if (policy) await this.startRiskReview(event, route, policy);
  }

  // The protected-path review exactly as before: same key, same dedupe, same early returns.
  private async startLegacyReview(event: ForgeEvent, route: string, deny: RegExp[], required: boolean): Promise<void> {
    const key = this.host.issueKey(event) + ':' + route + ':' + event.ci!.commit_sha.slice(0, 8);
    if (this.host.jobs.list().some((job) => job.key === key)) return;
    try {
      const files = await this.host.merger.changedFiles(event.repository.full_name, event.pull_request!.number);
      const hit = [...new Set(files.filter((name) => deny.some((pattern) => pattern.test(name))))];
      if (!hit.length && !required) return;
      this.host.jobs.add({
        key,
        label: route,
        event: {
          ...event,
          type: 'ci.sensitive',
          label: route,
          protected_files: hit.slice(0, 20),
          ...(required ? { security_required: true } : {}),
        },
        status: 'queued',
        created: this.host.now(),
      });
      await this.host.jobs.persist(this.host.now());
    } catch (error) {
      this.host.logger.error(
        'could not start the security review of ' + this.host.issueKey(event) + ':',
        error.message,
      );
    }
  }

  // An enforced risk assessment of the live head may also want an independent review. The job carries the exact head, merge base and policy
  // revision it belongs to, so a new revision or merge base gets its own evidence run. It never approves; a degraded record still gathers evidence.
  private async startRiskReview(event: ForgeEvent, route: string, policy: MergeRule): Promise<void> {
    const risk = policy.risk;
    if (risk?.mode !== 'enforced') return;
    try {
      const pr = await this.host.forge.getPull(event.repository.full_name, event.pull_request!.number);
      if (!pr || pr.state !== 'open' || pr.merged || pr.head?.sha !== event.ci!.commit_sha) return;
      const record = await evaluatePullRisk(this.host.forge, event.repository.full_name, pr, risk, this.host.now());
      const degraded = record.head === '' || record.missingEvidence.includes('diff_unknown');
      if (record.gates.securityReview !== true && !degraded) return;
      const key =
        this.host.issueKey(event) +
        ':' +
        route +
        ':risk:' +
        record.head +
        ':' +
        (record.mergeBase ?? 'none') +
        ':' +
        record.policyRevision;
      if (this.host.jobs.list().some((job) => job.key === key)) return;
      const files = await this.host.merger.changedFiles(event.repository.full_name, event.pull_request!.number);
      const hit = [...new Set(files.filter((name) => policy.deny.some((pattern) => pattern.test(name))))];
      this.host.jobs.add({
        key,
        label: route,
        event: {
          ...event,
          type: 'ci.sensitive',
          label: route,
          protected_files: hit.slice(0, 20),
          risk_review: { head: record.head, merge_base: record.mergeBase, policy_revision: record.policyRevision },
        },
        status: 'queued',
        created: this.host.now(),
      });
      await this.host.jobs.persist(this.host.now());
    } catch {
      this.host.logger.error('could not start the risk review of ' + this.host.issueKey(event));
    }
  }

  // A risk review belongs to one exact record. When it ends, the live record decides: a verdict written for the same tuple is trusted,
  // while a record that moved on makes this completion stale, so it hands nothing over and asks for a job for the new tuple.
  private async checkRiskReview(job: Job, event: ForgeEvent, pr: PullRequest): Promise<void> {
    const wanted = event.risk_review!;
    const policy = this.host.config.mergePolicy.get(event.repository.full_name.toLowerCase());
    if (!policy?.risk) {
      this.host.logger.error('risk review ' + job.key + ' ended but its repository has no risk policy');
      return;
    }
    const record = await evaluatePullRisk(
      this.host.forge,
      event.repository.full_name,
      pr,
      policy.risk,
      this.host.now(),
    );
    if (
      record.head !== wanted.head ||
      record.mergeBase !== wanted.merge_base ||
      record.policyRevision !== wanted.policy_revision
    ) {
      this.host.logger.error(
        'risk review ' + job.key + ' ended for a stale record, requesting ' + riskEvidenceLine(record),
      );
      const route =
        (typeof event.label === 'string' && event.label) ||
        [...this.host.config.routes].find(([, entry]) => entry.kind === 'sensitive_review')?.[0];
      if (route) await this.startRiskReview(event, route, policy);
      return;
    }
    if (await this.host.merger.riskSecurityReview(event.repository.full_name, event.pull_request!.number, record)) {
      await this.handOverAfterSecurity(job);
      return;
    }
    if (!job.verdict_retry) {
      Object.assign(job, {
        status: 'queued',
        verdict_retry: 1,
        started: undefined,
        conversation_id: undefined,
        finished: undefined,
        result: undefined,
      });
      this.host.logger.error('risk review ' + job.key + ' ended without a trusted verdict, running it once more');
      return;
    }
    this.host.logger.error('risk review ' + job.key + ' ended twice without a trusted verdict');
    await this.handOverAfterSecurity(job);
  }

  // The security review is advisory: when its run ends without the comment, run it once more; after that it is only logged.
  async checkSecurityReview(job: Job): Promise<void> {
    const event = job.event;
    if (job.infra_kind === 'clone' && job.status === 'queued') return;
    if (!this.host.config.forgeAccess || !event?.pull_request || !event.ci) return;
    try {
      const pr = await this.host.forge.getPull(event.repository.full_name, event.pull_request.number);
      if (!pr || pr.state !== 'open' || pr.merged) return;
      if (event.risk_review) {
        if (pr.head?.sha !== event.ci.commit_sha) return;
        await this.checkRiskReview(job, event, pr);
        return;
      }
      if (pr.head?.sha && pr.head.sha !== event.ci.commit_sha) return;
      if (
        await this.host.merger.securityReview(
          event.repository.full_name,
          event.pull_request.number,
          event.ci.commit_sha,
        )
      ) {
        await this.handOverAfterSecurity(job);
        return;
      }
      if (!job.verdict_retry) {
        Object.assign(job, {
          status: 'queued',
          verdict_retry: 1,
          started: undefined,
          conversation_id: undefined,
          finished: undefined,
          result: undefined,
        });
        this.host.logger.error('security review ' + job.key + ' ended without a comment, running it once more');
        return;
      }
      this.host.logger.error('security review ' + job.key + ' ended twice without a comment');
      await this.handOverAfterSecurity(job);
    } catch (error) {
      this.host.logger.error(
        'could not check the security review of #' + event.pull_request.number + ':',
        error.message,
      );
    }
  }

  // The hand-over of an approved protected-path pull request waits for its security review (see Merger.handle); when that run has ended
  // (with its comment, without one, or failed) the approval is looked at again, which hands the pull request over with what was found.
  async handOverAfterSecurity(job: Job): Promise<void> {
    const event = job.event;
    if (job.infra_kind === 'clone' && job.status === 'queued') return;
    if (!this.host.config.forgeAccess || !event?.pull_request || !event.ci) return;
    try {
      const pr = await this.host.forge.getPull(event.repository.full_name, event.pull_request.number);
      if (!pr || pr.state !== 'open' || pr.merged || pr.head?.sha !== event.ci.commit_sha) return;
      const labelled = (pr.labels || []).some((label: Json) => label.name === this.host.config.approvedLabel);
      if (
        !labelled &&
        !(
          this.host.config.verdictSource !== 'comment' &&
          (await this.host.merger.reviewOf(event.repository.full_name, event.pull_request.number, pr.head.sha)).ok
        )
      )
        return;
      await this.host.merger.handle(event);
    } catch (error) {
      this.host.logger.error(
        'could not hand #' + event.pull_request.number + ' over after its security review:',
        error.message,
      );
    }
  }
}
