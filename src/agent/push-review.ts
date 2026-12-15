import type { Forge } from '../forge/index.ts';
import { forgeTraits } from '../forge/traits.ts';
import type { BodyEditEvent, BranchPushEvent, DirectConfig, ForgeEvent, Json, Logger } from '../types.ts';
import type { JobStore } from '../store/jobs.ts';
import { issueOfBranch, isBotPull, pullBranch } from './bot.ts';
import type { Merger } from './merge.ts';
import type { ReviewSweep } from './review-sweep.ts';
import { ticketKey } from '../utils/keys.ts';

/**
 * What the push and body-edit reviews need from the dispatcher, read at call time (the same port style as ./composition.ts), so a replaced
 * member is seen the same way it was before the split.
 */
export interface PushReviewHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'note' | 'noted' | 'persist'>;
  readonly logger: Logger;
  readonly merger: Merger;
  readonly sweep: ReviewSweep;
  enqueue(event: ForgeEvent): Promise<{ status: string }>;
}

/**
 * The reviews that start from a commit on a branch rather than from a CI outcome: an agent edits its own pull request body, or a commit
 * arrives where no CI runs. One class so that a new trigger of this kind has one place to go.
 */
export class PushReview {
  private readonly host: PushReviewHost;

  constructor(host: PushReviewHost) {
    this.host = host;
  }

  async onBodyEdit(event: BodyEditEvent): Promise<string> {
    const label = [...this.host.config.routes].find(([, route]) => route.kind === 'ci_success')?.[0];
    if (!label) return 'no_review_route';
    let login: string | null | undefined;
    try {
      login = await this.host.forge.agentLogin?.();
    } catch (error) {
      this.host.logger.error('could not read agent login:', error.message);
    }
    if (!login) return 'agent_login_unknown';
    if (event.sender.login?.toLowerCase() !== login.toLowerCase()) return 'not_agent_edit';
    const repository = event.repository.full_name;
    const number = event.pull_request;
    let pr: Json;
    try {
      pr = await this.host.forge.getPull(repository, number);
    } catch (error) {
      this.host.logger.error('could not read pull request #' + number + ':', error.message);
      return 'pull_unreadable';
    }
    if (!pr || pr.state !== 'open' || pr.merged || pullBranch(pr) !== event.branch) return 'no_open_pull';
    const ticket = issueOfBranch(pullBranch(pr));
    if (
      ticket === null ||
      (pr.head?.repo?.full_name && pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase())
    )
      return 'not_an_agent_branch';
    const sha: string = pr.head.sha;
    if (typeof sha !== 'string' || sha.toLowerCase() !== event.after.toLowerCase()) return 'stale_push';
    const issue = ticket;
    if (this.host.sweep.activeOn(repository, number, ticketKey(repository, issue))) return 'review_active';
    const verdict = await this.host.merger.reviewOf(repository, number, sha, true);
    if (verdict.ok || verdict.reason !== 'not_ok') return 'not_not_ok';
    const evidence = verdict.evidence;
    if (
      !evidence ||
      !(this.host.config.allowedSenders?.has(evidence.author) ?? evidence.author === login.toLowerCase()) ||
      !namesOnlyBody(evidence.body.split('\n'), sha)
    )
      return 'not_body_only';
    const mark = 'bodyrereview:' + ticketKey(repository, number) + '@' + sha;
    if (this.host.jobs.noted(mark)) return 'rereview_used';
    // Reserve before awaiting CI so concurrent deliveries cannot start another review.
    this.host.jobs.note(mark);
    await this.host.jobs.persist();
    const state = await this.host.merger.ciGreen(repository, sha);
    if (!state) return 'ci_not_green';
    return (
      await this.host.enqueue({
        ...this.host.sweep.eventOf(repository, pr, { issue, bot: false }, sha, label, state),
        rereview: true,
      })
    ).status;
  }

  // REVIEW_WITHOUT_CI: a commit arrived on a branch (a push, or a pull request opened or updated). When it is the head of an open pull request of
  // an agent or a listed bot, in a repository that has no CI at that commit, no CI run will ever report, so the review starts as a green run
  // would have: the same event, the same key per commit, the same security review. Anything unclear (the forge cannot be read, the pull request
  // is gone or has moved on) starts nothing; the next event tries again.
  async onBranchPush(event: BranchPushEvent): Promise<string> {
    if (!this.host.config.reviewWithoutCi || !this.host.config.forgeAccess) return 'review_without_ci_off';
    const label = [...this.host.config.routes].find(([, route]) => route.kind === 'ci_success')?.[0];
    if (!label) return 'no_review_route';
    const repository = event.repository.full_name;
    let pr: Json;
    try {
      if (event.pull_request) pr = await this.host.forge.getPull(repository, event.pull_request);
      else
        pr = (await this.host.forge.listPulls(repository, { state: 'open', limit: 50 })).find(
          (entry: Json) => pullBranch(entry) === event.branch && entry.state === 'open',
        );
    } catch (error) {
      this.host.logger.error(
        'could not look for the pull request of ' + repository + ' ' + event.branch + ':',
        error.message,
      );
      return 'pull_unreadable';
    }
    if (!pr || pr.state !== 'open' || pr.merged || pullBranch(pr) !== event.branch) return 'no_open_pull';
    if (pr.head?.repo?.full_name && pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase())
      return 'not_an_agent_branch';
    const bot = isBotPull(
      {
        authors: this.host.config.botAuthors,
        prefixes: this.host.config.botBranchPrefixes,
        repos: this.host.config.botRepos,
      },
      pr,
      repository,
    );
    const ticket = issueOfBranch(pullBranch(pr));
    if (!bot && ticket === null) return 'not_an_agent_branch';
    // As for a CI outcome: an agent's commit counts only from a sender who may trigger runs; a bot is let in by BOT_AUTHORS.
    if (
      !bot &&
      this.host.config.allowedSenders &&
      !this.host.config.allowedSenders.has(String(event.sender.login || '').toLowerCase())
    )
      return 'sender_not_allowed';
    const sha: string = pr.head.sha;
    // The head of the pull request is read from the forge; an event for another commit is older or newer news and says nothing about it.
    if (typeof sha !== 'string' || sha.toLowerCase() !== event.after.toLowerCase()) return 'stale_push';
    try {
      const status = await this.host.forge.commitStatus(repository, sha);
      if (status?.total_count > 0) return 'ci_expected';
    } catch (error) {
      this.host.logger.error('commit status failed:', error.message);
      return 'ci_unknown';
    }
    if (!(await this.host.merger.noWorkflows(repository, sha))) return 'ci_expected';
    const number = pr.number;
    const issue = {
      number: bot ? number : ticket!,
      title: String(pr.title || '').slice(0, 1000),
      body: String(pr.body || '').slice(0, 50000),
      html_url: pr.html_url || null,
      comments: Number.isSafeInteger(pr.comments) && pr.comments > 0 ? pr.comments : 0,
      labels: [] as string[],
    };
    const ci: ForgeEvent = {
      type: 'ci.success',
      source: this.host.forge.kind,
      action: 'no_ci',
      ...(bot ? { bot: true } : {}),
      label,
      repository: event.repository,
      issue,
      pull_request: { number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
      ci: { run_id: null, workflow: '', commit_sha: sha, status: 'no_ci', html_url: null },
      sender: event.sender,
    };
    const result = await this.host.enqueue(ci);
    // One line per commit that started something; a duplicate (the push and the pull request event of one commit) says nothing more.
    if (result.status === 'queued' || result.status === 'deferred')
      this.host.logger.error(
        repository + '#' + number + ': no CI in ' + repository + ', reviewing ' + sha.slice(0, 7) + ' without it',
      );
    return result.status;
  }
}

export function namesOnlyBody(lines: string[], head?: string): boolean {
  const findings = lines.map((line) => line.trim()).filter(Boolean);
  const heading = /^(?:##\s+)?Verdict:\s*NOT OK$/i.test(findings[0] ?? '');
  if (heading) {
    findings.shift();
    const reviewed = /^Reviewed head:\s*([a-f0-9]{40}|[a-f0-9]{64})$/i.exec(findings[0] ?? '');
    if (head && reviewed?.[1] !== head) return false;
    if (reviewed) findings.shift();
    if (findings[0] === 'This review was generated by an AI agent (OpenHands) on behalf of the requester.')
      findings.shift();
  } else if (head) return false;
  return (
    findings.length > 0 &&
    findings.every(
      (line) =>
        /\b(pr|pull request)?\s*(body|description)\b|acceptance evidence/i.test(line) &&
        !/[\w./-]+\.(ts|js|json|md|yml|yaml|sh)\b|`[^`]+`/.test(line),
    )
  );
}
