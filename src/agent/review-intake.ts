import { createHash, randomUUID } from 'node:crypto';
import type { Forge } from '../forge/index.ts';
import type { Facts } from '../notify/texts.ts';
import type { JobLedger } from '../store/jobs.ts';
import { reviewEscalationMarker } from '../utils/markers.ts';
import { prKey } from '../utils/keys.ts';
import {
  type DirectConfig,
  type Json,
  type ForgeEvent,
  type Logger,
  REVIEW_ESCALATE_LABEL,
  REVIEW_ESCALATION_TEXT_LIMIT,
  REVIEW_FINDING_KEY_LIMIT,
  REVIEW_FINDING_LIMIT,
  REVIEW_HISTORY_LIMIT,
  type ReviewRoundRecord,
} from '../types.ts';
import type { Merger, VerdictEvidence } from './merge.ts';
import { parseReviewEvidence } from './review-evidence.ts';
import type { RecurringFindings } from './recurring.ts';

// The intake of a review: a verdict on a pull request becomes a changes round, a human review, or an escalation. The dispatcher hands over
// what it knows through this host; the rounds of one pull request are serialized here, so a replayed or mirrored verdict cannot spend a
// round twice.
export interface ReviewIntakeHost {
  config(): DirectConfig;
  jobs(): JobLedger;
  forge(): Forge;
  now(): number;
  logger(): Logger;
  merger(): Merger;
  recurring(): RecurringFindings;
  issueKey(event: ForgeEvent): string;
  markForHuman(
    event: ForgeEvent,
    text: string,
    reason?: string,
    facts?: Partial<Facts>,
    onMarked?: () => void,
  ): Promise<void>;
  enqueueOne(event: ForgeEvent, options?: { wake?: boolean }): Promise<{ status: string }>;
  approve(event: ForgeEvent): Promise<string>;
}

export class ReviewIntake {
  host: ReviewIntakeHost;
  // The pending rounds of each pull request, in arrival order.
  reviewMutations = new Map<string, Promise<unknown>>();

  constructor(host: ReviewIntakeHost) {
    this.host = host;
  }

  async onReview(event: ForgeEvent, approved: boolean): Promise<string> {
    // The review of HUMAN_LOGIN in comment mode (see onHumanReview). Nobody else's review is an event in comment mode.
    if (event.review?.human) return this.onHumanReview(event);
    if (event.type === 'pull_request.review_comment') return 'ignored_review';
    if (approved) return this.host.approve(event);
    if (!this.host.config().forgeAccess || !event.pull_request) return 'no_forge_access';
    return this.startChangesRound(event);
  }

  isHumanReviewAction(event: ForgeEvent): boolean {
    const human = this.host.config().humanLogin?.toLowerCase();
    return Boolean(event.review?.human || (human && event.sender?.login?.toLowerCase() === human));
  }

  // Serialize distinct deliveries for the same PR: neither a replay nor a mirrored verdict may spend a round twice.
  async startChangesRound(event: ForgeEvent): Promise<string> {
    if (!event.pull_request || event.bot || this.isHumanReviewAction(event)) return this.changesRound(event);
    const key = prKey(event.repository.full_name, event.pull_request.number);
    const active = this.reviewMutations.get(key);
    const next = (active ? active.catch(() => {}) : Promise.resolve()).then(() => this.changesRound(event));
    this.reviewMutations.set(key, next);
    try {
      return await next;
    } finally {
      if (this.reviewMutations.get(key) === next) this.reviewMutations.delete(key);
    }
  }

  private async changesRound(event: ForgeEvent): Promise<string> {
    const native = event.type === 'pull_request.review_rejected' && !event.review?.human;
    const repository = event.repository.full_name;
    const number = event.pull_request?.number;
    const human = this.isHumanReviewAction(event);
    const compare = !human && !event.bot;
    let pr: Json;
    let evidence: VerdictEvidence | undefined;
    if (number && this.host.config().forgeAccess && (native || compare)) {
      try {
        pr = await this.host.forge().getPull(repository, number);
        if (pr?.state === 'open' && !pr.merged && pr.head?.sha) {
          const review = await this.host.merger().reviewOf(repository, number, pr.head.sha, compare);
          if (native && review.reason !== 'changes_requested') return 'ignored_review';
          if (compare) evidence = review.evidence;
        } else if (native) return 'not_open';
      } catch (error) {
        this.host.logger().error('could not check the review of #' + number + ':', error.message);
        if (native) return 'review_unreadable';
      }
    }
    if (compare && number) {
      const key = prKey(repository, number);
      const record = this.host.jobs().reviewRounds.get(key);
      if (record?.escalation) {
        if (!record.escalation.posted && pr?.state === 'open' && !pr.merged)
          await this.deliverReviewEscalation(repository, number, record.escalation, true);
        return 'review_escalated';
      }
      if (pr?.labels?.some((label: Json) => label.name === REVIEW_ESCALATE_LABEL)) return 'review_escalated';
      const actor = (event.review?.reviewer || event.sender?.login || '').toLowerCase();
      if (evidence && record?.seen.includes(evidence.id)) return 'duplicate_review';
      if (evidence && actor === evidence.author && evidence.author !== this.host.config().humanLogin?.toLowerCase()) {
        const gated = await this.observeReview(repository, number, evidence);
        if (gated) return gated;
      }
    }
    // No worker fixes a bot's pull request (BOT_FIX_ROUNDS is 0): a human has to look at it.
    if (native && event.bot && !this.host.config().botFixRounds) {
      await this.host.markForHuman(
        event,
        'ForgeHands: a review asks for changes to this dependency update, and no worker fixes bot pull requests. A human has to look at it.',
        'bot_pull_request',
      );
      return 'handed_to_human';
    }
    if (this.host.config().routes.get(this.host.config().changesLabel)?.kind !== 'pull_request')
      return 'no_round_route';
    // The NOT OK points of this round count towards RECURRING_REASON_MIN (off by default; best effort, it never blocks the round).
    if (!event.bot && number && (native || event.review?.human || compare))
      await this.host.recurring().observe(repository, number);
    return (await this.host.enqueueOne({ ...event, label: this.host.config().changesLabel, label_event: false }))
      .status;
  }

  private async observeReview(
    repository: string,
    number: number,
    verdict: VerdictEvidence,
  ): Promise<string | undefined> {
    const key = prKey(repository, number);
    const record = this.host.jobs().reviewRounds.get(key) ?? { at: this.host.now(), seen: [] };
    const previous = record.previous;
    const parsed = parseReviewEvidence(verdict.body);
    const normalize = (text: string | null) => text?.trim().replace(/\s+/g, ' ');
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          verdict.author,
          [...new Set(parsed.findings.map((finding) => finding.key))].sort(),
          normalize(parsed.ticketFault),
          normalize(parsed.correctedTicket),
        ]),
      )
      .digest('hex');
    record.at = this.host.now();
    record.seen = [...record.seen, verdict.id].slice(-REVIEW_HISTORY_LIMIT);
    this.host.jobs().reviewRounds.set(key, record);
    if (
      previous &&
      previous.head === verdict.head &&
      previous.source !== verdict.source &&
      previous.fingerprint === fingerprint
    ) {
      // Retain the original verdict as the comparison point (and keep its identity within the bounded history).
      record.seen = [...record.seen.filter((id) => id !== previous.id), previous.id].slice(-REVIEW_HISTORY_LIMIT);
      await this.host.jobs().persist(this.host.now());
      return 'duplicate_review';
    }
    const findings = parsed.findings
      .filter((finding) => finding.key.length <= REVIEW_FINDING_KEY_LIMIT)
      .slice(0, REVIEW_FINDING_LIMIT);
    const match = findings.find((finding) => previous?.keys.includes(finding.key));
    record.previous = {
      id: verdict.id,
      head: verdict.head,
      source: verdict.source,
      fingerprint,
      keys: findings.map((finding) => finding.key),
      blockingFindings: findings.map((finding) => finding.quote.slice(0, REVIEW_FINDING_KEY_LIMIT)),
      firstHead: previous?.firstHead ?? previous?.head ?? verdict.head,
    };
    if (parsed.ticketFault || match) {
      const quote = (text: string) =>
        '    ' +
        text
          .replace(/[\x00-\x1f\x7f]/g, ' ')
          .replaceAll('@', '@\u200b')
          .slice(0, REVIEW_ESCALATION_TEXT_LIMIT / 2 - 150);
      const text =
        (parsed.ticketFault
          ? 'the reviewer reported a ticket fault:'
          : 'a blocking finding repeated in consecutive verdicts:') +
        '\n\n' +
        quote(parsed.ticketFault ?? match!.quote) +
        (parsed.correctedTicket ? '\n\nProposed correction:\n\n' + quote(parsed.correctedTicket) : '');
      record.escalation = { id: randomUUID(), text, posted: false };
      await this.host.jobs().persist(this.host.now());
      await this.deliverReviewEscalation(repository, number, record.escalation);
      return 'review_escalated';
    }
    await this.host.jobs().persist(this.host.now());
  }

  private async deliverReviewEscalation(
    repository: string,
    number: number,
    escalation: NonNullable<ReviewRoundRecord['escalation']>,
    retry = false,
  ): Promise<void> {
    const labels = await this.host.forge().labelsOf(repository, number);
    if (!labels?.some((label) => label.name === REVIEW_ESCALATE_LABEL)) {
      const label = await this.host.forge().findOrCreateLabel(repository, REVIEW_ESCALATE_LABEL, '#b60205');
      await this.host.forge().addLabels(repository, number, [label]);
    }
    if (!escalation.id) {
      escalation.id = randomUUID();
      await this.host.jobs().persist(this.host.now());
    }
    const marker = reviewEscalationMarker.format(escalation.id);
    const endsWithMarker = (body: string) => {
      const lines = body.split('\n');
      return (
        lines.length > 2 && lines.at(-2) === '' && reviewEscalationMarker.read(lines.at(-1)!)?.[0] === escalation.id
      );
    };
    const login = retry ? await this.host.forge().agentLogin?.() : null;
    const posted =
      login &&
      (await this.host.forge().listComments(repository, number, 100)).some(
        (comment) => comment.user?.login?.toLowerCase() === login && endsWithMarker(comment.body),
      );
    if (!posted) {
      await this.host
        .merger()
        .remark(
          repository,
          number,
          'This comment was created by an AI agent on behalf of the repository operator. No further changes round was started: ' +
            escalation.text +
            '\n\n' +
            marker,
          false,
          true,
        );
    }
    escalation.posted = true;
    await this.host.jobs().persist(this.host.now());
  }

  // In comment mode a review of HUMAN_LOGIN on an agent pull request (see normalizeReview). His request for changes on the
  // head commit starts the changes round, as the changes label does (humanTookOver applies: his action starts the rounds again). An approval or a
  // comment starts nothing and merges nothing: the merge stays driven by the label and the verdict. Anything unclear starts nothing.
  async onHumanReview(event: ForgeEvent): Promise<string> {
    if (event.type !== 'pull_request.review_rejected') return 'human_review_no_round';
    if (!this.host.config().forgeAccess || !event.pull_request) return 'no_forge_access';
    const repository = event.repository.full_name;
    const number = event.pull_request.number;
    const human = String(this.host.config().humanLogin || '').toLowerCase();
    let sha: string;
    try {
      const pr = await this.host.forge().getPull(repository, number);
      if (!pr || pr.state !== 'open' || pr.merged) return 'not_open';
      sha = pr.head.sha;
      // Only his request on the head commit counts: a review of an older commit, or one he has since replaced, says nothing about the head.
      if (!(await this.host.merger().nativeReviews(repository, number, sha)).changes.includes(human))
        return 'ignored_review';
    } catch (error) {
      this.host.logger().error('could not check the review of #' + number + ':', error.message);
      return 'review_unreadable';
    }
    const review = { ...event.review, reviewer: event.review?.reviewer ?? null, commit: sha };
    // One round per review and head commit: the same review again (a redelivery under another delivery id) starts nothing. The ledger keeps it.
    const base = this.host.issueKey(event) + ':';
    if (
      this.host
        .jobs()
        .list()
        .some(
          (job) =>
            job.key.startsWith(base) &&
            job.event.review?.human === true &&
            job.event.review.id === review.id &&
            job.event.review.commit === sha,
        )
    )
      return 'duplicate_review';
    // The approval was given for a commit that is now rejected: it comes off (best effort; the next green commit is reviewed again as usual).
    try {
      const approved = ((await this.host.forge().labelsOf(repository, number)) || []).find(
        (label) => label.name === this.host.config().approvedLabel,
      );
      if (approved) {
        await this.host.forge().removeLabel(repository, number, approved);
        this.host
          .logger()
          .error(
            this.host.issueKey(event) +
              ': ' +
              human +
              ' asked for changes, ' +
              this.host.config().approvedLabel +
              ' is taken off',
          );
      }
    } catch (error) {
      this.host
        .logger()
        .error('could not take ' + this.host.config().approvedLabel + ' off #' + number + ':', error.message);
    }
    return this.startChangesRound({ ...event, review });
  }

  // A comment of HUMAN_LOGIN on an open issue starts the last run of that issue again when that run failed or was handed to the human. The label of
  // that run starts again exactly as if it had just been added (enqueueOne: quota fallback, tiers, same-files and dependency waits all apply). Only
  // the latest run of the issue counts, and only when no run of it is active and the label is still on the issue. At most COMMENT_RESTARTS
  // restarts per issue and label; then one notice on the issue and nothing more. A comment starts at most one run (its id is kept in the ledger).
}
