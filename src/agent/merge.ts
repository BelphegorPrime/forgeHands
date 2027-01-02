import { DryLog, isDry } from '../dry.ts';
import { createForge, createTransport } from '../forge/index.ts';
import { metrics } from '../metrics.ts';
import { checksMessage } from '../notify/checks.ts';
import type { Notify } from '../notify/index.ts';
import { mentionOf, NO_NOTIFY } from '../notify/index.ts';
import type { Facts } from '../notify/texts.ts';
import { storedHotfixForPull } from '../release/hotfix/worker.ts';
import type { AuditInput } from '../store/audit.ts';
import type { JobLedger, RiskRecord } from '../store/jobs.ts';
import type { Forge, PullRequest, Transport } from '../types/forge.ts';
import type { DirectConfig, Fetch, ForgeEvent, Json, Logger } from '../types.ts';
import { botKey, prKey, ticketKey } from '../utils/keys.ts';
import { auditPolicyDigest } from './audit-context.ts';
import { isBotPull, issueOfBranch, pullBranch, REVERT_BRANCH } from './bot.ts';
import { checkFacts } from './checks.ts';
import { contractGate, touchesContract } from './contract-gate.ts';
import { holdEpicMergeClose } from './epic-close-hold.ts';
import { requiresSecurityReview } from './factory-routes.ts';
import { type HandoverTarget, tellHuman } from './handover.ts';
import { mergeDecisionAudit } from './merge-audit.ts';
import {
  type FamilyDecision,
  type FamilyLookup,
  reviewerFamilyDecision,
  unknownFamilyLookup,
} from './reviewer-family.ts';
import { evaluatePullRiskDetailed } from './risk-assessment.ts';
import { parseRiskEvidenceLines, type RiskTuple } from './risk-review-line.ts';
import type { RiskPolicy } from './risk-rules.ts';

const PAGE = 50;
export const MAX_FILES = 1000;
// A held two-key merge is looked at again this often (the timer in the dispatch tick), so that a lifted HOLD_LABEL or a new commit is noticed.
const HOLD_RECHECK_MS = 5 * 60000;
const DAY_MS = 24 * 60 * 60000;
// After the WIP marker is removed Forgejo works out `mergeable` again, a moment later: a false that is read right after is read again this often.
const MERGEABLE_REREADS = 4;
const MERGEABLE_WAIT_MS = 2000;
// A 'not merged' line is written once per pull request, head commit and reason in this span (a hold or a wait is looked at again every few minutes).
const DECISION_LOG_MS = 60 * 60000;
const DECISION_KEEP_MS = 7 * DAY_MS;
// The advisory part of a decision line stays one bounded line: it carries policy names and ids, never forge text.
const RISK_ITEMS = 5;
const RISK_REVISION_MAX = 12;
const RISK_HEAD_MAX = 12;
const RISK_ITEM_MAX = 60;

const riskText = (value: string, max = RISK_ITEM_MAX): string => {
  const clean = value.replace(/[\u0000-\u001f\u007f\s]+/g, '_').slice(0, max);
  return clean || '-';
};
const riskList = (values: string[]): string =>
  values.length === 0
    ? 'none'
    : values
        .slice(0, RISK_ITEMS)
        .map((value) => riskText(value))
        .join(',') + (values.length > RISK_ITEMS ? ',+' + (values.length - RISK_ITEMS) : '');
const riskFields = (risk: RiskRecord): string =>
  'risk ' +
  risk.severity +
  ' policy ' +
  riskText(risk.policyRevision, RISK_REVISION_MAX) +
  ' head ' +
  riskText(risk.head, RISK_HEAD_MAX) +
  ' rules ' +
  riskList(risk.matchedRuleIds) +
  ' missing ' +
  riskList(risk.missingEvidence);
// The dedupe key includes the policy revision and the evidence, so a changed assessment of the same head is logged again.
// Arrays are serialized as arrays, not joined, so two different evidence lists can never share a key.
const riskSignature = (risk: RiskRecord): string =>
  JSON.stringify([
    risk.severity,
    risk.policyRevision,
    risk.head,
    risk.mergeBase ?? '',
    risk.matchedRuleIds,
    risk.missingEvidence,
  ]);
// The identifying part of riskSignature: a risk hand-over is written once per head, merge base, policy revision and reason.
const riskGateKey = (risk: RiskRecord, reason: string): string =>
  JSON.stringify([risk.head, risk.mergeBase ?? '', risk.policyRevision, reason]);

// Merges the pull request of an agent issue (or of a dependency bot, BOT_AUTHORS) once the reviewer approved it, CI is green and it touches no protected path.
// What may merge is the operator's decision (MERGE_POLICY, per repository), never the repository's or the agent's.
export interface VerdictEvidence {
  source: 'review' | 'comment';
  id: string;
  head: string;
  author: string;
  body: string;
}

type ReviewResult = { ok: boolean; reason?: string; evidence?: VerdictEvidence; trustedApproval?: boolean };

// The pull request a message of the merger is about; its title comes with the facts.
const pullTarget = (repository: string, number: number, url?: unknown): HandoverTarget => ({
  repository,
  number,
  pullRequest: true,
  url,
});

export class Merger {
  refreshConflict?: (event: ForgeEvent, pr: Json) => Promise<'updating' | 'handled' | 'unavailable'>;
  config: DirectConfig;
  send: Fetch;
  logger: Logger;
  later: (run: () => void, ms: number) => void;
  dry: DryLog;
  forge: Forge;
  // The wire: what every call of this merger passes through. A test replaces it; the paths stay the forge's.
  transport: ReturnType<typeof createTransport>;
  // The last merge decision per pull request ("repo#<pr>", lower case): the reason it was not merged (or 'merged'), and when. The status page shows it.
  decisions = new Map<string, { reason: string; at: number }>();
  // When a 'not merged' line was last written, per "repo#<pr>@<sha>:<reason>" (see report).
  decisionLogged = new Map<string, number>();
  // Which risk assessment started last per pull request: a slower, older read must not replace a newer snapshot.
  riskEpoch = new Map<string, number>();
  // The risk hand-overs and family holds written in this process, keyed by pull request and riskGateKey (or head and reason): a sweep or a replay does not repeat them.
  riskRemarked = new Set<string>();
  // The model families of the reviewer and the worker of a head (REVIEWER_FAMILY_POLICY). A test or a later source replaces it; the default knows no family.
  familyLookup: FamilyLookup = unknownFamilyLookup;
  // Set by the dispatcher: is a security review of this commit still queued or running? Then the hand-over waits for it.
  securityPending: (repository: string, number: number, sha: string) => boolean = () => false;
  // Tells the ledger that ForgeHands merged a ticket or handed it to a human (ticket: "repo#issue" or "repo!pr<n>"); the dispatcher sets it, see Dispatcher.noteTicket.
  note: (ticket: string, fact: 'merged' | 'blocked') => void = () => {};
  // Tells the human by a message of ForgeHands' own (src/notify); the dispatcher sets it. Off by default.
  notifier: Notify = NO_NOTIFY;
  // Writes one audit record (the dispatcher sets it to the ledger's safe writer). A decision is recorded, never a waiting state.
  audit: (input: AuditInput) => void = () => {};
  // Repository@commit pairs known to have no workflow file (REVIEW_WITHOUT_CI), for this process only. "Has CI" is never kept: a workflow
  // file can arrive with the next commit, and a commit that has them must be looked at again.
  noCiSeen = new Set<string>();
  // Repositories whose missing CI was reported (CHECKS_FROM_CI), once per process.
  checksNoticed = new Set<string>();
  // The ledger (the dispatcher sets it): holds of two-key merges are kept there, so that a restart neither loses nor shortens one.
  ledger: JobLedger | null = null;
  now: () => number = Date.now;
  // The wait between re-reads of `mergeable` (see readMergeable). A test replaces it.
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    config: DirectConfig,
    send: Fetch,
    logger: Logger = console,
    later: (run: () => void, ms: number) => void = (run, ms) => {
      setTimeout(run, ms).unref();
    },
    dry: DryLog = new DryLog(logger),
  ) {
    this.config = config;
    this.send = send;
    this.logger = logger;
    this.later = later;
    this.dry = dry;
    this.transport = createTransport(config, send, dry);
    this.forge = createForge(config, (...args) => this.call(...args));
  }

  call(...args: Parameters<Transport>): Promise<Json> {
    return this.transport(...args);
  }

  // Is the commit green? 'green': every check reports and succeeds. 'no_ci': nothing reports and the repository has no workflow file at that
  // commit (REVIEW_WITHOUT_CI), so there is nothing to wait for. A repository with workflows that has not reported yet is not green, and
  // neither is a failing, pending or unreadable one. A failing status call throws, the caller decides what an unknown answer means.
  async ciGreen(repository: string, sha: string): Promise<'green' | 'no_ci' | false> {
    const status = await this.forge.commitStatus(repository, sha);
    if (status?.state === 'success' && status.total_count > 0) return 'green';
    return !(status?.total_count > 0) && (await this.noWorkflows(repository, sha)) ? 'no_ci' : false;
  }

  // Does this commit have no CI that could run: no workflow file in the tree? Only a positive answer is kept, and only in memory. Off
  // switch, a forge that cannot tell, an unreadable forge: all of them answer false ("unknown"), so nothing is reviewed on a guess.
  async noWorkflows(repository: string, sha: string): Promise<boolean> {
    if (!this.config.reviewWithoutCi || !this.config.forgeAccess || !this.forge.hasWorkflows) return false;
    const key = repository.toLowerCase() + '@' + sha;
    if (this.noCiSeen.has(key)) return true;
    try {
      if (await this.forge.hasWorkflows(repository, sha)) return false;
    } catch (error) {
      this.logger.error(
        'could not tell whether ' +
          repository +
          ' has workflows at ' +
          sha.slice(0, 7) +
          ', not treating it as without CI:',
        error.message,
      );
      return false;
    }
    this.noCiSeen.add(key);
    return true;
  }

  async changedFiles(repository: string, number: number): Promise<string[]> {
    const names: string[] = [];
    for (let page = 1; names.length < MAX_FILES; page++) {
      const files = await this.forge.pullFiles(repository, number, PAGE, page);
      if (!Array.isArray(files) || !files.length) break;
      for (const file of files) names.push(file.filename, ...(file.previous_filename ? [file.previous_filename] : []));
      if (files.length < PAGE) break;
    }
    return names.filter((name) => typeof name === 'string');
  }

  // `human`: the comment hands the pull request to a human, so it mentions him (and is the only kind that does).
  async remark(repository: string, number: number, text: string, human = false, retryable = false): Promise<void> {
    const mention = human ? mentionOf(this.config) : '';
    try {
      await this.forge.addComment(repository, number, mention + 'ForgeHands: ' + text);
    } catch (error) {
      if (retryable) throw error;
      this.logger.error('could not comment on #' + number + ':', error.message);
    }
  }

  // Returns the outcome as a status string; nothing here throws. Every outcome is reported (see report): a merge, or the reason it did not merge.
  async handle(event: ForgeEvent, regraced = false): Promise<string> {
    const seen: { sha: string | null; risk?: RiskRecord; paths?: string[] | null; issue?: number } = { sha: null };
    const outcome = await this.decide(event, regraced, seen);
    this.report(event.repository.full_name, event.pull_request?.number ?? 0, outcome, seen.sha, seen.risk, seen.issue);
    return outcome;
  }

  // Writes the decision of a pull request that had an approval signal: one line for a merge, one for a refusal (`not merged: <reason>`, at most
  // once per head commit and reason per hour), a counter for both, and the last decision for the status page. Called by handle, and by the
  // dispatcher for an approval that never reached handle (see Dispatcher.approve, enqueue). Never throws.
  report(
    repository: string,
    number: number,
    outcome: string,
    sha: string | null,
    risk?: RiskRecord,
    issue?: number,
  ): void {
    const name = ticketKey(repository, number);
    const now = this.now();
    this.recordDecision(repository, number, outcome, sha, issue);
    if (outcome === 'merged') {
      this.decisions.delete(name);
      metrics.inc('forgehands_merge_decisions_total', { result: 'merged', reason: 'merged' });
      this.logger.error(
        repository +
          '#' +
          number +
          ': merged (' +
          String(sha || '').slice(0, 7) +
          ')' +
          (risk ? ' [' + riskFields(risk) + ']' : ''),
      );
      return;
    }
    metrics.inc('forgehands_merge_decisions_total', { result: 'not_merged', reason: outcome });
    this.decisions.set(name, { reason: outcome, at: now });
    for (const [key, entry] of [...this.decisions]) if (now - entry.at > DECISION_KEEP_MS) this.decisions.delete(key);
    const logKey = name + '@' + String(sha || '') + ':' + outcome + (risk ? '|' + riskSignature(risk) : '');
    const last = this.decisionLogged.get(logKey);
    if (last !== undefined && now - last < DECISION_LOG_MS) return;
    this.decisionLogged.set(logKey, now);
    if (this.decisionLogged.size > 1000)
      for (const [key, at] of [...this.decisionLogged])
        if (now - at >= DECISION_LOG_MS) this.decisionLogged.delete(key);
    this.logger.error(
      repository + '#' + number + ': not merged: ' + outcome + (risk ? ' [' + riskFields(risk) + ']' : ''),
    );
  }

  // One audit record per decision that ends on this head (see merge-audit.ts). A dry run decided nothing, so it writes none.
  private recordDecision(
    repository: string,
    number: number,
    outcome: string,
    sha: string | null,
    issue?: number,
  ): void {
    if (isDry(this.config, repository)) return;
    const record = mergeDecisionAudit({
      repository,
      number,
      issue,
      outcome,
      sha,
      policyDigest: auditPolicyDigest('merge', {
        method: this.config.mergeMethod,
        verdictSource: this.config.verdictSource,
      }),
      occurredAt: this.now(),
    });
    if (record) this.audit(record);
  }

  // The decision of handle, without the report. `seen.sha` is set once the head commit is known.
  async decide(
    event: ForgeEvent,
    regraced: boolean,
    seen: { sha: string | null; risk?: RiskRecord; paths?: string[] | null; issue?: number },
  ): Promise<string> {
    const repository = event.repository.full_name;
    const policy = this.config.mergePolicy.get(repository.toLowerCase());
    if (!policy || !this.config.forgeAccess) return 'no_merge_policy';
    const number = event.pull_request!.number;
    try {
      const pr = await this.forge.getPull(repository, number);
      if (!pr || pr.state !== 'open' || pr.merged) return 'not_open';
      // Ordinary approval must not bypass the separate hotfix flow, even after a PR retarget.
      if (
        storedHotfixForPull(this.ledger?.list() ?? [], repository, pullBranch(pr)) !== undefined ||
        storedHotfixForPull(this.ledger?.list() ?? [], repository, event.pull_request?.head_ref ?? '') !== undefined
      )
        return 'hotfix_requires_release_flow';
      // Judged from the pull request as Forgejo has it now, not from the event: an agent branch, or a pull request of a listed bot.
      const bot = isBotPull(
        { authors: this.config.botAuthors, prefixes: this.config.botBranchPrefixes, repos: this.config.botRepos },
        pr,
        repository,
      );
      if (!bot && issueOfBranch(pullBranch(pr)) === null) return 'not_an_agent_branch';
      const sha = pr.head.sha;
      // The base the decision is for: the merge must land on it, and the ledger keeps it. A pull request without a base ref is read as the default branch.
      const base: string | null = pr.base?.ref || null;
      seen.sha = sha;
      if (!bot) seen.issue = issueOfBranch(pullBranch(pr)) ?? undefined;
      // Advisory only, and read before the verdict and CI so a refusal also carries the snapshot. It is recomputed on every look,
      // so a sweep or a replay after a restart can never inherit an earlier assessment.
      await this.recordRisk(repository, number, pr, policy, seen);
      // A revert pull request (REVERT_ON_RED) is an agent pull request as any other, but skips the hold and the daily limit.
      const revert = REVERT_BRANCH.test(pullBranch(pr));
      const labels = (pr.labels || []).map((label: Json) => label.name);
      // The approval label (comment mode, or a human's) is a claim; native reviews need no label, they are the proof themselves.
      const labelled = labels.includes(this.config.approvedLabel);
      if (!labelled && this.config.verdictSource === 'comment') return 'not_approved';
      if (labels.includes(this.config.blockedLabel)) return metrics.refused('blocked');
      // The verdict for this very commit is the proof. Without one nothing is merged.
      const review = await this.reviewOf(repository, number, sha);
      // A failed check is the same refusal as a red CI at the merge gate below, and takes no approval label off.
      if (review.reason === 'ci_failed') return metrics.refused('ci_not_green');
      // No label to take off: a review that does not (yet) say yes is simply not a reason to merge.
      if (!labelled && !review.ok)
        return review.reason === 'changes_requested'
          ? 'changes_requested'
          : review.reason === 'not_enough'
            ? 'awaiting_approvals'
            : 'not_approved';
      // The reviewer sometimes sets the label a moment before it posts the verdict comment. A label that arrives first is looked at
      // once more after a short wait, instead of being taken off at once (the wait does not hold the webhook delivery).
      if (!review.ok && review.reason === 'none' && !regraced && this.config.approvalGraceMs > 0) {
        this.later(() => {
          this.handle(event, true).catch((error) => this.logger.error('late approval check failed:', error.message));
        }, this.config.approvalGraceMs);
        return 'awaiting_review';
      }
      if (!review.ok) {
        this.note(this.ticketOf(repository, number, bot ? null : pullBranch(pr)), 'blocked');
        await this.rejectApproval(repository, number, sha, review.reason, pr);
        return metrics.refused('no_valid_review');
      }
      const ci = await this.ciGreen(repository, sha);
      if (!ci) return metrics.refused('ci_not_green');
      const changed = await this.changedFiles(repository, number);
      // Only in enforced risk mode do the verified diff paths join the classification. A path the provider's diff proves (both sides of a
      // rename) counts too; the union can only add files, so it never makes the legacy result weaker. Advisory, or a diff that could not
      // be verified (paths null), keeps exactly the changed list.
      const riskPaths = policy.risk?.mode === 'enforced' ? (seen.paths ?? null) : null;
      const files = riskPaths === null ? changed : [...new Set([...changed, ...riskPaths])];
      const protectedFiles = files.filter((name) => policy.deny.some((pattern) => pattern.test(name)));
      // Forgejo refuses to merge a pull request titled as work in progress (and reports it as not mergeable). Approved and green is
      // the end of the work in progress, for a human as much as for ForgeHands: the marker goes before either merges it. Only after
      // the title is clean does `mergeable` say anything about conflicts, so look at the pull request again.
      let current = pr;
      if (this.forge.isWip(pr.title || '')) {
        await this.forge.setPullTitle(repository, number, this.forge.stripWip(pr.title));
        current = await this.readMergeable(repository, number);
      }
      let twoKeys = false;
      if (protectedFiles.length) {
        // The human gets one comment with everything he needs: why a human, which paths, what the security review found. While a security
        // review of this commit is still under way the hand-over waits for it (the dispatcher hands over when that run ends).
        if (
          this.hasSecurityRoute() &&
          this.securityPending(repository, number, sha) &&
          !(await this.securityReview(repository, number, sha))
        )
          return 'awaiting_security_review';
        if (!(await this.twoKeysHold(repository, number, sha, policy, protectedFiles))) {
          await this.remark(
            repository,
            number,
            await this.handOverText(repository, number, sha, policy, protectedFiles, current?.mergeable === false),
            true,
          );
          await this.tellHandOver(repository, number, sha, policy, protectedFiles, current);
          return metrics.refused('protected_paths');
        }
        twoKeys = true;
      }
      if (current?.mergeable === false) {
        const refresh = await this.refreshConflict?.(event, current);
        if (refresh === 'updating') {
          await this.remark(
            repository,
            number,
            'the pull request is being updated; the new head needs a fresh review.',
          );
        }
        if (refresh && refresh !== 'unavailable') return metrics.refused('not_mergeable');
        await this.remark(
          repository,
          number,
          'approved and green, but the pull request does not merge cleanly (conflict). A human has to look at it.',
          true,
        );
        tellHuman(this, 'conflict', pullTarget(repository, number, current?.html_url), { title: current?.title });
        return metrics.refused('not_mergeable');
      }
      // The additive risk gates of an enforced policy come after every legacy guard (which keeps its own result) and before the two-key
      // limit and hold, so that a review the risk policy adds uses that same hold. Advisory policies never reach here.
      // `riskAdded`: the risk policy, not a legacy guard, is what made this merge a two-key one; only that hold is tied to the risk record.
      let riskAdded = false;
      if (policy.risk?.mode === 'enforced') {
        // Without this look's assessment (it failed, or a newer look owns the snapshot) the gates cannot be judged: the merge waits, never goes on.
        if (!seen.risk) return metrics.refused('risk_unavailable');
        const gate = await this.riskGates(repository, number, sha, current ?? pr, seen.risk, twoKeys);
        if (gate.outcome) return gate.outcome;
        riskAdded = gate.twoKeys && !twoKeys;
        twoKeys = gate.twoKeys;
      }
      // The two keys have agreed and everything else holds: the daily limit (TWO_KEYS_DAILY_LIMIT) and a hold (TWO_KEYS_HOLD_MINUTES) come before the merge.
      // REVIEWER_FAMILY_POLICY: a policy other than off asks for the families of this head, and a required hold ends this look (no retry).
      // A preferred report is written into the merge comment below, so the decision stays visible on the pull request.
      let familyReport = '';
      const familyPolicy = this.config.reviewerFamilyPolicy ?? 'off';
      if (familyPolicy !== 'off') {
        const pair = await this.familyLookup(repository, number, sha);
        const family = reviewerFamilyDecision(familyPolicy, pair.reviewer, pair.worker);
        if (family.action === 'hold') {
          await this.holdForFamily(repository, number, sha, family);
          return metrics.refused('reviewer_family');
        }
        if (family.action === 'report')
          familyReport =
            '\n\nREVIEWER_FAMILY_POLICY=preferred: the model family of the ' +
            (family.reason === 'unknown'
              ? 'reviewer or the worker is unknown'
              : 'reviewer and the worker is the same') +
            ', merged anyway.';
      }
      // REPO_CONTRACT_GATE: what the contract on the base branch adds comes after every operator guard, so it can only refuse, never release.
      const contractBase = current?.base?.sha ?? '';
      if (this.config.repoContractGate) {
        const refused = await this.contractRefusal(repository, number, sha, contractBase, changed, policy, current);
        if (refused) return refused;
      }
      if (requiresSecurityReview(this.config, repository)) {
        const refused = await this.factoryRefusal(repository, number, sha, current);
        if (refused) return refused;
      }
      if (twoKeys && !revert) {
        if (this.config.twoKeysDailyLimit && this.twoKeysToday(repository) >= this.config.twoKeysDailyLimit) {
          const limit = 'daily limit of ' + this.config.twoKeysDailyLimit + ' merges through two keys reached';
          // A risk-added review has no protected path to explain; its hand-over says what the policy requires instead.
          const because = protectedFiles.length
            ? await this.handOverText(repository, number, sha, policy, protectedFiles, false)
            : 'approved and green, but the risk policy requires an independent security review of this commit that says OK.';
          await this.remark(
            repository,
            number,
            because + '\n\nNot merged: ' + limit + ' (TWO_KEYS_DAILY_LIMIT). A human has to merge it.',
            true,
          );
          if (protectedFiles.length) await this.tellHandOver(repository, number, sha, policy, protectedFiles, current);
          return metrics.refused('daily_limit');
        }
        const gate = await this.holdGate(repository, number, sha, labels, riskAdded ? seen.risk : undefined);
        if (gate !== 'go') return gate;
      }
      // HOLD_LABEL is the operator's stop for every merge, not only a two-key one (that one waits in its hold above): a plain pull request,
      // a revert and a two-key merge without TWO_KEYS_HOLD_MINUTES stay unmerged while it is on. Taking it off is a label change that carries
      // the approval, so the merge is looked at again then.
      if (labels.includes(this.config.holdLabel)) return metrics.refused('held_label');
      // The pull request is read again before it merges. A retarget since the decision means the approval, the review and the gates were for
      // another base, so nothing merges into the new one; an unreadable pull request does not merge either.
      const fresh = await this.forge.getPull(repository, number);
      if (!fresh || (fresh.base?.ref || null) !== base) return metrics.refused('base_changed');
      // The base branch moved since the contract was read, and the new commit may carry a stricter one: it is judged again.
      if (this.config.repoContractGate && (fresh.base?.sha ?? '') !== contractBase) {
        const moved = fresh.base?.sha ?? '';
        const refused = await this.contractRefusal(repository, number, sha, moved, changed, policy, fresh);
        if (refused) return refused;
      }
      // The risk assessment is of one head and one merge base. If either moved since it was read, the merge waits for a new assessment.
      if (policy.risk?.mode === 'enforced' && seen.risk) {
        if (fresh?.head?.sha !== seen.risk.head || (fresh.merge_base || null) !== seen.risk.mergeBase)
          return metrics.refused('risk_stale');
      }
      await this.forge.mergePull(repository, number, {
        method: this.config.mergeMethod,
        headSha: sha,
        deleteBranch: true,
      });
      metrics.inc('forgehands_merges_total', { repository: repository.toLowerCase() });
      await this.recordMerge(repository, number, pullBranch(pr), twoKeys, base);
      this.note(this.ticketOf(repository, number, bot ? null : pullBranch(pr)), 'merged');
      const checks = ci === 'no_ci' ? 'there is no CI in this repository' : 'CI green';
      await this.remark(
        repository,
        number,
        (twoKeys
          ? protectedFiles.length
            ? 'merged: approved by the reviewer and the security review, ' +
              checks +
              '; the protected paths it touches are configured for two keys.'
            : 'merged: approved by the reviewer and the security review the risk policy requires, ' + checks + '.'
          : 'merged: approved by the reviewer, ' + checks + ', no protected path touched.') + familyReport,
      );
      // A bot's pull request belongs to no ticket: there is nothing to close.
      if (bot) return 'merged';
      const issue = issueOfBranch(pullBranch(pr))!;
      try {
        if (!(await holdEpicMergeClose(this.config, this.forge, this.ledger, repository, issue, this.logger))) {
          await this.forge.closeIssue(repository, issue);
        }
      } catch (error) {
        this.logger.error('could not close issue #' + issue + ':', error.message);
      }
      return 'merged';
    } catch (error) {
      this.logger.error('auto-merge of ' + repository + '#' + number + ' failed:', error.message);
      await this.remark(
        repository,
        number,
        'approved and green, but the merge failed (' +
          String(error.message).slice(0, 120) +
          '). A human has to look at this pull request.',
        true,
      );
      tellHuman(this, 'failed', pullTarget(repository, number), { why: 'merge_failed' });
      return metrics.refused('merge_failed');
    }
  }

  // The advisory risk record of this head: explanatory data for the decision log and the ledger, never a gate. The verified diff paths
  // are handed to the decision in `seen.paths`, transiently: they are never serialised into the record or the ledger. A read, a failed
  // assessment or a failed write is logged and the merge goes on exactly as without a risk policy.
  async recordRisk(
    repository: string,
    number: number,
    pr: PullRequest,
    policy: { risk?: RiskPolicy },
    seen: { risk?: RiskRecord; paths?: string[] | null },
  ): Promise<void> {
    if (!policy.risk) return;
    const key = prKey(repository, number);
    const epoch = (this.riskEpoch.get(key) ?? 0) + 1;
    this.riskEpoch.set(key, epoch);
    // Only a stable code is logged: the thrown value may carry forge text and may not even be an Error.
    const logFailure = (code: string): void =>
      this.logger.error(
        'advisory risk of ' + repository + '#' + number + ' failed: ' + code + ' (the decision is unchanged)',
      );
    let detailed: { record: RiskRecord; paths: string[] | null };
    try {
      detailed = await evaluatePullRiskDetailed(this.forge, repository, pr, policy.risk, this.now(), logFailure);
    } catch {
      logFailure('assessment_failed');
      return;
    }
    // A newer look at the same pull request owns the snapshot; this slower one must not overwrite it or log it as current.
    if (this.riskEpoch.get(key) !== epoch) return;
    seen.risk = detailed.record;
    seen.paths = detailed.paths;
    if (!this.ledger) return;
    this.ledger.setRiskRecord(detailed.record);
    try {
      await this.ledger.persist(this.now());
    } catch {
      logFailure('persist_failed');
    }
  }

  // The pull request as Forgejo has it once the WIP marker is gone. Forgejo recomputes `mergeable` asynchronously, so a false read right after the
  // title change may be stale: it is read again up to MERGEABLE_REREADS times, MERGEABLE_WAIT_MS apart. Only a false that stays is a conflict.
  async readMergeable(repository: string, number: number): Promise<Json> {
    let pull = await this.forge.getPull(repository, number);
    for (let read = 0; read < MERGEABLE_REREADS && pull?.mergeable === false; read++) {
      await this.sleep(MERGEABLE_WAIT_MS);
      pull = await this.forge.getPull(repository, number);
    }
    return pull;
  }

  // What ForgeHands merged goes to the ledger: the merge commit, read from the pull request after the merge (Forgejo's merge call does not return
  // it), and whether two keys merged it. A dry run merged nothing; a failed read keeps the record without the commit. Best effort.
  async recordMerge(
    repository: string,
    number: number,
    branch: string,
    twoKeys: boolean,
    base: string | null,
  ): Promise<void> {
    if (!this.ledger || isDry(this.config, repository)) return;
    let sha: string | null = null;
    try {
      const pr = await this.forge.getPull(repository, number);
      sha = pr?.merge_commit_sha || null;
    } catch (error) {
      this.logger.error('could not read the merge commit of #' + number + ':', error.message);
    }
    this.ledger.merges.push({
      repository: repository.toLowerCase(),
      number,
      branch,
      sha,
      merged_at: this.now(),
      two_keys: twoKeys,
      // A merge into the default branch is written without a base too, as before this was kept; REVERT_ON_RED reads both the same way.
      ...(base ? { base } : {}),
    });
    await this.saveLedger();
  }

  // The merges through two keys of this repository in the last 24 hours (TWO_KEYS_DAILY_LIMIT). Without a ledger, none.
  twoKeysToday(repository: string): number {
    if (!this.ledger) return 0;
    const since = this.now() - DAY_MS;
    return this.ledger.merges.filter(
      (entry) => entry.two_keys && entry.repository === repository.toLowerCase() && entry.merged_at > since,
    ).length;
  }

  // The hold of a two-key merge (TWO_KEYS_HOLD_MINUTES): 'go' when the merge may happen now; otherwise 'held' (the hold runs; it is started here, and
  // commented once per hold period) or 'held_label' (HOLD_LABEL is on). A hold belongs to one commit: a new commit clears it. Taking the label off
  // starts a full hold period again, so the operator always gets the whole time. Off (0) or without a ledger: 'go'.
  // A hold the risk policy added is also tied to its merge base and policy revision (`risk`): a change of either starts a full hold period, as a
  // new commit does. A legacy hold has no risk fields and is not compared on them.
  async holdGate(
    repository: string,
    number: number,
    sha: string,
    labels: string[],
    risk?: RiskRecord,
  ): Promise<'go' | 'held' | 'held_label'> {
    const store = this.ledger;
    if (!store || !this.config.twoKeysHoldMinutes) return 'go';
    const key = prKey(repository, number);
    const now = this.now();
    let hold = store.holds.get(key);
    // Without a risk record this look does not judge the risk fields: a hold that a legacy guard keeps does not restart on every pass.
    const riskMoved =
      hold?.risk_policy_revision !== undefined &&
      risk !== undefined &&
      (hold.risk_policy_revision !== risk.policyRevision || (hold.risk_merge_base ?? null) !== risk.mergeBase);
    if (hold && (hold.sha !== sha || riskMoved)) {
      store.holds.delete(key);
      hold = undefined;
    }
    // A hold keeps the risk fields it has; a new one takes them from the risk record, when there is one.
    const bound =
      hold?.risk_policy_revision !== undefined
        ? { risk_merge_base: hold.risk_merge_base ?? null, risk_policy_revision: hold.risk_policy_revision }
        : risk
          ? { risk_merge_base: risk.mergeBase, risk_policy_revision: risk.policyRevision }
          : {};
    if (labels.includes(this.config.holdLabel)) {
      store.holds.set(key, {
        repository,
        number,
        sha,
        since: hold?.since ?? now,
        merge_after: null,
        check_at: now + HOLD_RECHECK_MS,
        ...bound,
      });
      await this.saveLedger();
      return 'held_label';
    }
    if (hold && hold.merge_after !== null) {
      if (hold.merge_after > now) {
        hold.check_at = Math.min(hold.merge_after, now + HOLD_RECHECK_MS);
        return 'held';
      }
      store.holds.delete(key);
      return 'go';
    }
    // No hold yet, or HOLD_LABEL came off: a full hold period starts now.
    const until = now + this.config.twoKeysHoldMinutes * 60000;
    store.holds.set(key, {
      repository,
      number,
      sha,
      since: now,
      merge_after: until,
      check_at: Math.min(until, now + HOLD_RECHECK_MS),
      ...bound,
    });
    await this.saveLedger();
    try {
      await this.forge.findOrCreateLabel(repository, this.config.holdLabel, '#fbca04');
    } catch (error) {
      this.logger.error('could not create the label ' + this.config.holdLabel + ':', error.message);
    }
    await this.remark(
      repository,
      number,
      'approved by both keys. It merges at ' +
        new Date(until).toISOString().slice(11, 16) +
        ' UTC unless the label `' +
        this.config.holdLabel +
        '` is put on this pull request or a new commit arrives.',
      true,
    );
    return 'held';
  }

  // The timer of the holds, called once per dispatch tick. A hold that is due is looked at through handle(), which merges when the hold has ended
  // and everything still holds (the reviewer, the security review, CI, mergeable, HOLD_LABEL off). A pull request that closed or got a new commit
  // loses its hold. Returns whether a hold was looked at.
  async recheckHolds(): Promise<boolean> {
    const store = this.ledger;
    if (!store || !store.holds.size) return false;
    let looked = false;
    for (const [key, hold] of [...store.holds]) {
      if (hold.check_at > this.now()) continue;
      looked = true;
      try {
        const pr = await this.forge.getPull(hold.repository, hold.number);
        if (!pr || pr.state !== 'open' || pr.merged || pr.head?.sha !== hold.sha) {
          store.holds.delete(key);
          continue;
        }
        await this.handle({
          repository: { full_name: hold.repository },
          pull_request: { number: hold.number },
        } as unknown as ForgeEvent);
      } catch (error) {
        this.logger.error('could not look again at the hold of #' + hold.number + ':', error.message);
      }
      // Whatever handle() decided, a hold whose time has run out is over; a held one is looked at again soon.
      const left = store.holds.get(key);
      if (left && left.merge_after !== null && left.merge_after <= this.now()) store.holds.delete(key);
      else if (left) left.check_at = Math.min(left.merge_after ?? Infinity, this.now() + HOLD_RECHECK_MS);
    }
    if (looked) await this.saveLedger();
    return looked;
  }

  async saveLedger(): Promise<void> {
    try {
      await this.ledger!.persist(this.now());
    } catch (error) {
      this.logger.error('could not persist the holds:', error.message);
    }
  }

  // The verdict word of the latest security review comment for this commit ("OK" or "CONCERNS"), or null. Advisory, written by the
  // sensitive reviewer: `## Security review: OK|CONCERNS` and the first eight characters of the commit.
  async securityReview(repository: string, number: number, sha: string): Promise<string | null> {
    const comments = await this.forge.listComments(repository, number, 100);
    const found = (Array.isArray(comments) ? comments : [])
      .filter(
        (comment: Json) =>
          !this.config.securityReviewers ||
          this.config.securityReviewers.has(String(comment.user?.login || comment.user?.username || '').toLowerCase()),
      )
      .map((comment: Json) => ({ at: Date.parse(comment.created_at), text: String(comment.body || '').slice(0, 600) }))
      .filter(
        (entry) =>
          /security review\s*:\s*(ok|concerns)\b/i.test(entry.text.slice(0, 200)) &&
          entry.text.includes(sha.slice(0, 8)),
      )
      .sort((a, b) => a.at - b.at)
      .at(-1);
    return found ? (/concerns/i.test(found.text.slice(0, 200)) ? 'CONCERNS' : 'OK') : null;
  }

  // The trusted verdict for a risk record: the latest comment by an allowlisted reviewer that names exactly the record's own
  // head, merge base and policy revision in the canonical evidence line. The allowlist is mandatory here; anything else is no verdict.
  async riskSecurityReview(repository: string, number: number, record: RiskRecord): Promise<'OK' | 'CONCERNS' | null> {
    return (await this.riskReviewOutcome(repository, number, record)).verdict;
  }

  // The trusted verdict together with why there is none, from one read of the comments. `stale`: an allowlisted verdict exists
  // but for another head, merge base or policy revision; `missing`: nothing usable at all, an unreadable forge included.
  private async riskReviewOutcome(
    repository: string,
    number: number,
    record: RiskRecord,
  ): Promise<{ verdict: 'OK' | 'CONCERNS' | null; code?: 'security_review_missing' | 'security_review_stale' }> {
    const verdicts = await this.riskReviewVerdicts(repository, number);
    if (verdicts === null) return { verdict: null, code: 'security_review_missing' };
    const exact = verdicts
      .filter(
        (entry) =>
          entry.tuple.head === record.head &&
          entry.tuple.mergeBase === record.mergeBase &&
          entry.tuple.policyRevision === record.policyRevision,
      )
      .sort((a, b) => a.at - b.at);
    const found = exact.at(-1);
    if (found) return { verdict: found.verdict };
    return { verdict: null, code: verdicts.length ? 'security_review_stale' : 'security_review_missing' };
  }

  // Every risk verdict comment of the pull request, or null when there is no allowlist or the comments cannot be read. Only an
  // allowlisted login, an uppercase verdict at the top of the body and exactly one evidence line make a verdict.
  private async riskReviewVerdicts(
    repository: string,
    number: number,
  ): Promise<{ at: number; verdict: 'OK' | 'CONCERNS'; tuple: RiskTuple }[] | null> {
    const reviewers = this.config.securityReviewers;
    if (!reviewers || reviewers.size === 0) return null;
    let comments: Json;
    try {
      comments = await this.forge.listComments(repository, number, 100);
    } catch {
      return null;
    }
    if (!Array.isArray(comments)) return null;
    const verdicts: { at: number; verdict: 'OK' | 'CONCERNS'; tuple: RiskTuple }[] = [];
    for (const comment of comments as Json[]) {
      if (!reviewers.has(String(comment.user?.login || comment.user?.username || '').toLowerCase())) continue;
      const text = String(comment.body || '').slice(0, 2000);
      const header = text.slice(0, 200);
      // Only an uppercase OK or CONCERNS immediately at the top of the body is a verdict; two headers cancel each other out.
      const found = [...header.matchAll(/## Security review: (OK|CONCERNS)\b/g)].map((match) => match[1]);
      if (!/^## Security review: (?:OK|CONCERNS)\b/.test(header) || new Set(found).size !== 1) continue;
      const tuples = parseRiskEvidenceLines(text);
      const distinct = new Set(
        tuples.map((tuple) => `${tuple.head}|${tuple.mergeBase ?? 'none'}|${tuple.policyRevision}`),
      );
      if (distinct.size !== 1) continue;
      verdicts.push({ at: Date.parse(comment.created_at), verdict: found[0] as 'OK' | 'CONCERNS', tuple: tuples[0] });
    }
    return verdicts;
  }

  // The comment of a required family hold: once per head and reason, so a repeated look does not repeat it. Not a hand-over:
  // the policy, not a person, decides when the pull request can merge.
  private async holdForFamily(
    repository: string,
    number: number,
    sha: string,
    decision: Extract<FamilyDecision, { action: 'hold' }>,
  ): Promise<void> {
    const key = prKey(repository, number) + '|family|' + sha + '|' + decision.reason;
    if (this.riskRemarked.has(key)) return;
    this.riskRemarked.add(key);
    const why =
      decision.reason === 'unknown'
        ? 'the model family of the reviewer or the worker is not known, so their independence is not shown'
        : 'the reviewer and the worker ran on the same model family';
    await this.remark(
      repository,
      number,
      'approved and green, but not merged: REVIEWER_FAMILY_POLICY is required and ' +
        why +
        ' for commit ' +
        sha.slice(0, 8) +
        '.',
    );
  }

  // The refusal of a factory profile with `security_review`, or null when a trusted reviewer said OK to this very commit. It runs after every
  // operator guard and only ever refuses. What cannot be read counts as missing, and a hand-over is written once per head and reason.
  private async factoryRefusal(repository: string, number: number, sha: string, pr: Json): Promise<string | null> {
    // Without SECURITY_REVIEWERS anyone could have written the comment, the worker included, so it proves nothing here.
    const verdict = this.config.securityReviewers?.size
      ? await this.securityReview(repository, number, sha).catch(() => null)
      : null;
    if (verdict === 'OK') return null;
    if (verdict === null && this.securityPending(repository, number, sha)) return 'awaiting_security_review';
    const why =
      verdict === 'CONCERNS'
        ? 'the security review of this commit has CONCERNS'
        : 'there is no trusted security review of this commit';
    const key = prKey(repository, number) + '|factory|' + sha + '|' + why;
    if (!this.riskRemarked.has(key)) {
      this.riskRemarked.add(key);
      await this.remark(
        repository,
        number,
        'approved and green, but not merged automatically: the factory profile of this repository requires a security review that says OK, and ' +
          why +
          ' (' +
          sha.slice(0, 8) +
          ').',
        true,
      );
      tellHuman(this, 'handover', pullTarget(repository, number, pr?.html_url), {
        title: pr?.title,
        reason: 'the factory profile requires a security review that says OK',
      });
    }
    return metrics.refused('factory_security_review');
  }

  // The refusal of the repository contract for this head, or null when it asks for nothing more. A hand-over is written once per head and set of
  // reasons; the base commit is not part of that key, because every other merge moves it.
  private async contractRefusal(
    repository: string,
    number: number,
    sha: string,
    baseSha: string,
    changed: string[],
    policy: { risk?: RiskPolicy },
    pr: Json,
  ): Promise<string | null> {
    const gate = await contractGate({
      forge: this.forge,
      repository,
      head: sha,
      baseSha,
      contractTouched: touchesContract(changed, MAX_FILES),
      publishers: policy.risk?.trustedCheckPublishers ?? [],
      // Without SECURITY_REVIEWERS anyone could have written the comment, the worker included, so it proves nothing here.
      securityVerdict: async () =>
        this.config.securityReviewers?.size
          ? await this.securityReview(repository, number, sha).catch(() => null)
          : null,
      securityPending: () => this.securityPending(repository, number, sha),
    });
    switch (gate.action) {
      case 'pass':
        return null;
      case 'wait':
        return gate.outcome === 'awaiting_security_review' ? gate.outcome : metrics.refused(gate.outcome);
      case 'human':
        break;
    }
    const key = prKey(repository, number) + '|contract|' + sha + '|' + JSON.stringify(gate.reasons);
    if (!this.riskRemarked.has(key)) {
      this.riskRemarked.add(key);
      await this.remark(
        repository,
        number,
        'approved and green, but not merged automatically: the engineering contract of this repository hands commit ' +
          sha.slice(0, 8) +
          ' to a human.\n\n' +
          gate.reasons.map((reason) => '- ' + reason).join('\n'),
        true,
      );
      tellHuman(this, 'handover', pullTarget(repository, number, pr?.html_url), {
        title: pr?.title,
        reason: 'the repository contract requires a human',
      });
    }
    return metrics.refused('contract_human');
  }

  // The additive risk gates of an enforced policy: they only ever add a requirement to a decision that would otherwise merge.
  // The legacy guards ran first and keep their results; the two-key limit and hold follow, so a review this policy adds uses that hold.
  async riskGates(
    repository: string,
    number: number,
    sha: string,
    pr: Json,
    record: RiskRecord,
    twoKeys: boolean,
  ): Promise<{ outcome: string | null; twoKeys: boolean }> {
    const reasons: string[] = [];
    if (record.missingEvidence.includes('diff_unknown'))
      reasons.push('the changed files could not be verified (`diff_unknown`)');
    if (record.severity === 'unknown') reasons.push('the risk severity is unknown');
    if (record.gates.human) reasons.push('the risk policy keeps these changes for a person');
    for (const code of record.missingEvidence)
      if (code.startsWith('migration_proof_missing:'))
        reasons.push(
          'the migration proof check `' + code.slice('migration_proof_missing:'.length) + '` did not report success',
        );
    // An explicit human reason goes first: a pull request with unverifiable migration proof must reach a person even when an ordinary named check is also missing.
    if (reasons.length)
      return { outcome: await this.handOverRisk(repository, number, pr, record, reasons, 'none'), twoKeys };
    // A named check must report its own success; the aggregate CI green is no substitute for it. This refusal stays before the security review.
    if (record.missingEvidence.some((code) => code.startsWith('check_missing:')))
      return { outcome: metrics.refused('risk_checks_missing'), twoKeys };
    if (!record.gates.securityReview) return { outcome: null, twoKeys };
    const review = await this.riskReviewOutcome(repository, number, record);
    if (review.verdict === 'OK') return { outcome: null, twoKeys: true };
    if (review.verdict === 'CONCERNS')
      return {
        outcome: await this.handOverRisk(
          repository,
          number,
          pr,
          record,
          ['the security review of this commit has CONCERNS'],
          'concerns',
        ),
        twoKeys,
      };
    // No trusted verdict for this exact tuple: wait while its job runs, otherwise hand over. An absent or unreadable review is never OK.
    if (this.securityPending(repository, number, sha)) return { outcome: 'awaiting_security_review', twoKeys };
    const code = review.code ?? 'security_review_missing';
    if (!record.missingEvidence.includes(code)) record.missingEvidence.push(code);
    reasons.push(
      code === 'security_review_stale'
        ? 'the security review is for another head, merge base or policy revision (`security_review_stale`)'
        : 'there is no trusted security review of this commit (`security_review_missing`)',
    );
    return { outcome: await this.handOverRisk(repository, number, pr, record, reasons, 'none'), twoKeys };
  }

  // The comment that hands a pull request to the human because the risk policy asks for one: the record's own bounded fields and
  // stable codes, never forge text. One per head, merge base, policy revision and reason, so a sweep or a replay does not repeat it.
  private async handOverRisk(
    repository: string,
    number: number,
    pr: Json,
    record: RiskRecord,
    reasons: string[],
    security: 'ok' | 'concerns' | 'none',
  ): Promise<string> {
    const key = prKey(repository, number) + '|' + riskGateKey(record, 'risk_human');
    if (!this.riskRemarked.has(key)) {
      this.riskRemarked.add(key);
      await this.remark(
        repository,
        number,
        'approved and green, but not merged automatically: the risk policy hands this pull request to a human.\n\n' +
          'The risk assessment of commit ' +
          record.head.slice(0, 8) +
          ' (' +
          riskFields(record) +
          ') requires:\n' +
          reasons.map((reason) => '- ' + reason).join('\n'),
        true,
      );
      tellHuman(this, 'handover', pullTarget(repository, number, pr?.html_url), {
        title: pr?.title,
        reason: 'the risk policy requires a human',
        security,
      });
    }
    return metrics.refused('risk_human');
  }

  // Two keys: every protected file is also a `two_keys` file of the policy, a security review route exists and its comment for this very
  // commit says OK (the second key, a different agent run than the reviewer's). Anything else leaves the pull request to the human.
  twoKeyFiles(policy: { deny: RegExp[]; twoKeys?: RegExp[] }, files: string[]): string[] {
    return (policy.twoKeys || []).length
      ? files.filter((file) => policy.twoKeys!.some((pattern) => pattern.test(file)))
      : [];
  }

  async twoKeysHold(
    repository: string,
    number: number,
    sha: string,
    policy: { deny: RegExp[]; twoKeys?: RegExp[] },
    files: string[],
  ): Promise<boolean> {
    if (!this.hasSecurityRoute() || !files.length || this.twoKeyFiles(policy, files).length !== files.length)
      return false;
    try {
      return (await this.securityReview(repository, number, sha)) === 'OK';
    } catch (error) {
      this.logger.error('could not read the security review of #' + number + ':', error.message);
      return false;
    }
  }

  hasSecurityRoute(): boolean {
    return [...this.config.routes.values()].some((route) => route.kind === 'sensitive_review');
  }

  // The comment that hands a protected-path pull request to the human: what is done, why a human, which paths (with the reason of the
  // policy where it has one), what the security review found and, if Forgejo already reports a conflict, that it is being resolved.
  async handOverText(
    repository: string,
    number: number,
    sha: string,
    policy: { patterns: string[]; deny: RegExp[]; reasons: (string | null)[]; twoKeys?: RegExp[] },
    files: string[],
    conflict: boolean,
  ): Promise<string> {
    const groups = new Map<number, string[]>();
    for (const file of [...new Set(files)]) {
      const index = policy.deny.findIndex((pattern) => pattern.test(file));
      groups.set(index, [...(groups.get(index) || []), file]);
    }
    const lines = [...groups].map(
      ([index, list]) =>
        '- `' +
        policy.patterns[index] +
        '`' +
        (policy.reasons[index] ? ': ' + policy.reasons[index] : '') +
        ' (' +
        list.slice(0, 5).join(', ') +
        (list.length > 5 ? ', and ' + (list.length - 5) + ' more' : '') +
        ')',
    );
    const security = await this.securityLine(repository, number, sha);
    const second = this.twoKeyFiles(policy, [...new Set(files)]);
    const qualified = second.length
      ? 'Of these files, ' +
        second.slice(0, 5).join(', ') +
        (second.length > 5 ? ' and ' + (second.length - 5) + ' more' : '') +
        (second.length === new Set(files).size
          ? ' are all configured for two keys, but that needs a security review of this commit that says OK.'
          : ' would qualify for two keys, but not every protected file does.')
      : '';
    return [
      'approved and green, but not merged automatically: it touches protected paths. It is ready for a human to merge.',
      'The reviewer approved commit ' +
        sha.slice(0, 8) +
        ' and CI is green. A human merges it because the merge policy keeps these paths for a person:\n' +
        lines.join('\n'),
      ...(security ? [security.trim()] : []),
      ...(qualified && this.hasSecurityRoute() ? [qualified] : []),
      ...(conflict
        ? [
            this.forge.agent(repository).name +
              ' reports a conflict with the default branch; a conflict round resolves it before the merge.',
          ]
        : []),
    ].join('\n\n');
  }

  // The hand-over of a protected-path pull request as a message: the reason of the policy for the matching patterns (else the message says
  // that protected paths are touched), how many files, and what the security review found. Best effort, never throws.
  async tellHandOver(
    repository: string,
    number: number,
    sha: string,
    policy: { patterns: string[]; deny: RegExp[]; reasons: (string | null)[] },
    files: string[],
    pr: Json,
  ): Promise<void> {
    if (!this.notifier.wants('handover')) return;
    try {
      const unique = [...new Set(files)];
      const reasons = [
        ...new Set(
          unique
            .map((file) => policy.reasons[policy.deny.findIndex((pattern) => pattern.test(file))])
            .filter((reason): reason is string => Boolean(reason)),
        ),
      ];
      let security: Facts['security'] = 'none';
      if (this.hasSecurityRoute()) {
        const verdict = await this.securityReview(repository, number, sha).catch(() => null);
        security = verdict === 'OK' ? 'ok' : verdict === 'CONCERNS' ? 'concerns' : 'none';
      }
      tellHuman(this, 'handover', pullTarget(repository, number, pr?.html_url), {
        title: pr?.title,
        files: unique.length,
        reason: reasons.join('; '),
        security,
      });
    } catch (error) {
      this.logger.error('could not build the notification of #' + number + ':', error.message);
    }
  }

  // One sentence for the comment that hands a protected-path pull request to the human. Empty without a security review route.
  async securityLine(repository: string, number: number, sha: string): Promise<string> {
    if (!this.hasSecurityRoute()) return '';
    try {
      const verdict = await this.securityReview(repository, number, sha);
      if (verdict === 'CONCERNS')
        return ' The security review of this commit has CONCERNS: read its comment before you merge.';
      if (verdict === 'OK') return ' The security review of this commit found no concerns.';
      return ' There is no security review of this commit yet.';
    } catch (error) {
      this.logger.error('could not read the security review of #' + number + ':', error.message);
      return '';
    }
  }

  // The verdict of the pull request for this commit, from the source the operator chose (VERDICT_SOURCE).
  async reviewOf(
    repository: string,
    number: number,
    sha: string,
    withEvidence = false,
    strict = false,
  ): Promise<ReviewResult> {
    const record = this.ledger?.reviewRounds.get(prKey(repository, number));
    const result = await this.selectVerdict(
      repository,
      number,
      sha,
      withEvidence || Boolean(record && record.previous),
      strict,
    );
    if (result.ok && result.trustedApproval && this.ledger && record?.previous) {
      delete record.previous;
      await this.ledger
        .persist(this.now())
        .catch((error) => this.logger.error('could not save the review streak reset:', error.message));
    }
    return result;
  }

  private async selectVerdict(
    repository: string,
    number: number,
    sha: string,
    withEvidence: boolean,
    strict = false,
  ): Promise<ReviewResult> {
    if (this.config.checksFromCi) {
      const refused = await this.checksVerdict(repository, sha);
      if (refused) return refused;
    }
    const source = this.config.verdictSource;
    if (source === 'comment') return this.commentVerdict(repository, number, sha, withEvidence, strict);
    let native: ReviewResult;
    try {
      native = await this.nativeVerdict(repository, number, sha, withEvidence, strict);
    } catch (error) {
      // Only `both` has another source to fall back on; `review` fails (the merge reports it) rather than guess.
      if (strict || source === 'review') throw error;
      this.logger.error('could not read the reviews of #' + number + ', going by the verdict comment:', error.message);
      return this.commentVerdict(repository, number, sha, withEvidence, strict);
    }
    if (native.ok || source === 'review' || native.reason === 'changes_requested') return native;
    // `both`: a verdict comment counts too, unless a current review asks for changes (that one wins).
    return this.commentVerdict(repository, number, sha, withEvidence, strict);
  }

  // CHECKS_FROM_CI: a head whose recorded check failed gets no OK, whatever the reviewer wrote. A head without any CI is reported once per
  // repository to the human and is judged as before: revert-on-red and verification need CI, so the operator should know it is missing.
  // Never throws; an unreadable check is `unknown` and decides nothing.
  async checksVerdict(repository: string, sha: string): Promise<{ ok: false; reason: string } | null> {
    const facts = await checkFacts(this.forge, repository, sha, this.logger, this.config.reviewWithoutCi);
    if (facts.state === 'failure') return { ok: false, reason: 'ci_failed' };
    const key = repository.toLowerCase();
    if (facts.state === 'none' && !this.checksNoticed.has(key)) {
      this.checksNoticed.add(key);
      this.logger.error(
        repository +
          ' has no CI (no workflow file at ' +
          sha.slice(0, 8) +
          '): revert-on-red and verification cannot work there',
      );
      if (this.notifier.wants('checks'))
        this.notifier.notify(checksMessage(this.config.notify.language, repository, sha), repository);
    }
    return null;
  }

  // The native reviews of the head commit: per reviewer only the latest approval or request for changes counts, and only when it is not
  // dismissed, not stale and written for exactly this commit (`commit_id`). An approval of somebody who may not approve (Forgejo: `official`
  // false) and an approval whose body is shorter than MIN_REVIEW_CHARS (no evidence) do not count; a request for changes always does.
  // `any`: some reviewer has given a verdict on this commit, whatever it is.
  async nativeReviews(
    repository: string,
    number: number,
    sha: string,
  ): Promise<{ approvals: string[]; changes: string[]; any: boolean }> {
    const { approvals, changes, any } = await this.nativeDecisions(repository, number, sha);
    return { approvals, changes, any };
  }

  private async nativeDecisions(repository: string, number: number, sha: string, strict = false) {
    const reviews = await this.forge.listReviews(repository, number);
    if (strict && !Array.isArray(reviews)) throw new Error('Review list unavailable');
    const latest = new Map<string, Json>();
    for (const review of Array.isArray(reviews) ? reviews : []) {
      const login = String(review.user?.login || '').toLowerCase();
      if (!login || review.dismissed || review.stale || review.commit_id !== sha) continue;
      if (review.state !== 'APPROVED' && review.state !== 'REQUEST_CHANGES') continue;
      const previous = latest.get(login);
      const at = Date.parse(review.submitted_at || '') || 0;
      if (
        !previous ||
        at > (Date.parse(previous.submitted_at || '') || 0) ||
        (at === (Date.parse(previous.submitted_at || '') || 0) && Number(review.id) > Number(previous.id))
      )
        latest.set(login, review);
    }
    const approvals: string[] = [];
    const changes: string[] = [];
    for (const [login, review] of latest) {
      if (review.state === 'REQUEST_CHANGES') changes.push(login);
      else if (review.official !== false && String(review.body || '').length >= this.config.minReviewChars)
        approvals.push(login);
    }
    const rejection = [...latest.values()]
      .filter((review) => review.state === 'REQUEST_CHANGES')
      .sort(
        (a, b) => (Date.parse(a.submitted_at) || 0) - (Date.parse(b.submitted_at) || 0) || Number(a.id) - Number(b.id),
      )
      .at(-1);
    return { approvals, changes, any: latest.size > 0, rejection };
  }

  async nativeVerdict(
    repository: string,
    number: number,
    sha: string,
    withEvidence = false,
    strict = false,
  ): Promise<ReviewResult> {
    const { approvals, changes, any, rejection } = await this.nativeDecisions(repository, number, sha, strict);
    if (changes.length) {
      const evidence = withEvidence && rejection?.official !== false && this.verdictEvidence('review', rejection, sha);
      return { ok: false, reason: 'changes_requested', ...(evidence ? { evidence } : {}) };
    }
    if (approvals.length >= this.config.requiredApprovals) {
      const trustedApproval =
        withEvidence &&
        approvals.filter((login) => this.trustedReviewer(login)).length >= this.config.requiredApprovals;
      return { ok: true, ...(trustedApproval ? { trustedApproval } : {}) };
    }
    return { ok: false, reason: any ? 'not_enough' : 'none' };
  }

  // The latest review comment of the current commit: written after the commit, long enough to hold evidence, and starting with
  // "Verdict: OK" or "Verdict: NOT OK". A comment of anybody counts (a human may review too); the latest one decides.
  async commentVerdict(
    repository: string,
    number: number,
    sha: string,
    withEvidence = false,
    strict = false,
  ): Promise<ReviewResult> {
    let since = 0;
    let knownHead = false;
    try {
      const time = Date.parse((await this.forge.commitTime(repository, sha)) || '');
      if (Number.isFinite(time)) {
        since = time;
        knownHead = true;
      }
    } catch (error) {
      this.logger.error(
        'could not read the time of commit ' + sha.slice(0, 8) + ', counting every review comment:',
        error.message,
      );
    }
    if (strict && !knownHead) throw new Error('Review head time unavailable');
    const comments = await this.forge.listComments(repository, number, 100);
    if (strict && (!Array.isArray(comments) || comments.length >= 100)) throw new Error('Review history unavailable');
    const verdicts = (Array.isArray(comments) ? comments : [])
      .filter(
        (comment: Json) =>
          Date.parse(comment.created_at) >= since && String(comment.body || '').length >= this.config.minReviewChars,
      )
      .map((comment: Json) => ({
        comment,
        at: Date.parse(comment.created_at),
        match: /verdict\s*:\s*(not\s+ok|ok)\b/i.exec(String(comment.body).slice(0, 300)),
      }))
      .filter((entry) => entry.match)
      .sort((a, b) => a.at - b.at);
    const last = verdicts.at(-1);
    if (!last) return { ok: false, reason: 'none' };
    const evidence = withEvidence && knownHead && this.verdictEvidence('comment', last.comment, sha);
    if (!/^not/i.test(last.match![1])) return { ok: true, ...(evidence ? { trustedApproval: true } : {}) };
    return { ok: false, reason: 'not_ok', ...(evidence ? { evidence } : {}) };
  }

  private trustedReviewer(login: string): boolean {
    return Boolean(login && (!this.config.allowedSenders || this.config.allowedSenders.has(login)));
  }

  private verdictEvidence(source: VerdictEvidence['source'], verdict: Json, head: string): VerdictEvidence | undefined {
    const id = String(verdict?.id ?? '');
    const author = String(verdict?.user?.login ?? '').toLowerCase();
    if (!/^\d{1,18}$/.test(id) || !head || head.length > 64 || !this.trustedReviewer(author)) return;
    return { source, id: source + ':' + id + ':' + head, head, author, body: String(verdict.body || '') };
  }

  // The first lines of the verdict the reviewer gave on this commit, for the human (the review comment that starts with `Verdict:`, else the review
  // that asks for changes). Empty when none is found; a read that fails throws, and the caller decides.
  async verdictLines(repository: string, number: number, sha: string): Promise<string[]> {
    const firstLines = (body: unknown): string[] =>
      String(body || '')
        .split('\n')
        .map((line) => line.trim().slice(0, 200))
        .filter(Boolean);
    if (this.config.verdictSource !== 'review') {
      const time = Date.parse((await this.forge.commitTime(repository, sha)) || '');
      const since = Number.isFinite(time) ? time : 0;
      const comments = await this.forge.listComments(repository, number, 100);
      const last = (Array.isArray(comments) ? comments : [])
        .filter(
          (comment: Json) =>
            Date.parse(comment.created_at) >= since &&
            String(comment.body || '').length >= this.config.minReviewChars &&
            /verdict\s*:\s*(not\s+ok|ok)\b/i.test(String(comment.body || '').slice(0, 300)),
        )
        .sort((a: Json, b: Json) => Date.parse(a.created_at) - Date.parse(b.created_at))
        .at(-1);
      if (last) return firstLines(last.body);
    }
    if (this.config.verdictSource !== 'comment') {
      const reviews = await this.forge.listReviews(repository, number);
      const last = (Array.isArray(reviews) ? reviews : [])
        .filter(
          (review: Json) =>
            review.commit_id === sha &&
            review.state === 'REQUEST_CHANGES' &&
            !review.dismissed &&
            !review.stale &&
            String(review.body || '').length >= this.config.minReviewChars,
        )
        .sort((a: Json, b: Json) => (Date.parse(a.submitted_at || '') || 0) - (Date.parse(b.submitted_at || '') || 0))
        .at(-1);
      if (last) return firstLines(last.body);
    }
    return [];
  }

  // An approval without a review behind it: take it off, say so, hand the pull request to a human. Best effort.
  // The ledger's name of a ticket: "repo#issue" for an agent branch (ai/issue-<n>), "repo!pr<n>" for a bot's pull request (no branch given).
  ticketOf(repository: string, number: number, agentBranch: string | null): string {
    return agentBranch === null ? botKey(repository, number) : ticketKey(repository, issueOfBranch(agentBranch)!);
  }

  async rejectApproval(repository: string, number: number, sha: string, reason?: string, pr?: Json): Promise<void> {
    metrics.inc('forgehands_blocks_total', { reason: 'approval_not_trusted' });
    const event = { repository: { full_name: repository }, pull_request: { number } };
    await this.clearApproval(event);
    const what =
      reason === 'changes_requested'
        ? 'a review of commit ' + sha.slice(0, 8) + ' asks for changes'
        : reason === 'not_enough'
          ? 'commit ' +
            sha.slice(0, 8) +
            ' has fewer than the ' +
            this.config.requiredApprovals +
            ' approving review(s) (REQUIRED_APPROVALS) of reviewers who may approve, each with at least ' +
            this.config.minReviewChars +
            ' characters of evidence'
          : reason === 'not_ok'
            ? 'the latest review of commit ' + sha.slice(0, 8) + ' says NOT OK'
            : this.config.verdictSource === 'review'
              ? 'there is no approving review for commit ' + sha.slice(0, 8)
              : 'there is no review comment for commit ' +
                sha.slice(0, 8) +
                ' that starts with \"Verdict: OK\" and holds evidence (at least ' +
                this.config.minReviewChars +
                ' characters)';
    await this.remark(
      repository,
      number,
      'the label ' +
        this.config.approvedLabel +
        ' was set, but ' +
        what +
        '. The approval is not trusted and was taken off. A human has to look at this pull request, or push a commit to run the review again.',
      true,
    );
    tellHuman(this, 'blocked', pullTarget(repository, number, pr?.html_url), {
      why: 'approval_not_trusted',
      title: pr?.title,
    });
    try {
      const label = await this.forge.findOrCreateLabel(repository, this.config.blockedLabel, '#b60205');
      await this.forge.addLabels(repository, number, [label]);
    } catch (error) {
      this.logger.error('could not mark the pull request:', error.message);
    }
  }

  // A new round or review means the earlier approval no longer covers the branch. Best effort.
  async clearApproval(event: { repository: { full_name: string }; pull_request?: { number: number } }): Promise<void> {
    if (!this.config.forgeAccess) return;
    const repository = event.repository.full_name;
    const number = event.pull_request!.number;
    try {
      const labels = await this.forge.labelsOf(repository, number);
      const approved = (labels || []).find((label) => label.name === this.config.approvedLabel);
      if (approved) await this.forge.removeLabel(repository, number, approved);
    } catch (error) {
      this.logger.error('could not clear the approval of #' + number + ':', error.message);
    }
  }
}
