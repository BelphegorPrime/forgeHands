// The hand-over: the one place that hands a pull request or an issue to a human. It counts it (forgehands_blocks_total), keeps blocked_at
// on the ticket, tells the human, and writes the comment with the mention and the blocked label. The words of the comment stay with the
// caller, and so does what the forge text in them looks like (quoted data, see quoteOf in handback.ts). The mention rule is mentionOf.
import { metrics } from '../metrics.ts';
import type { Notify } from '../notify/index.ts';
import { mentionOf, pullUrl } from '../notify/index.ts';
import type { Facts } from '../notify/texts.ts';
import { immediateMessage } from '../notify/texts.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Logger } from '../types.ts';
import { botKey, ticketKey } from '../utils/keys.ts';

/** What a hand-over is about: a pull request, or an issue (an epic has no pull request, its issue gets the comment and the label). */
export interface HandoverTarget {
  repository: string;
  number: number;
  pullRequest: boolean;
  title?: string;
  /** The forge's own address of it, checked before it is used as a link. */
  url?: unknown;
  /** The ledger key of the ticket's work; without one it is "repo#number". */
  ticket?: string;
}

export interface HandoverDeps {
  config: DirectConfig;
  forge: Forge;
  notifier: Notify;
  logger: Logger;
  /** Keeps a fact for the summary of the ticket (the dispatcher's noteTicket). */
  note: (ticket: string, patch: { blocked_at: number }) => void;
  now: () => number;
}

export interface HandOverOptions {
  /** Why: the label of the counter and of the notification (`conflict`, `failed_run` and `epic_gaps` have their own kind, the rest is `blocked`). */
  reason?: string;
  facts?: Partial<Facts>;
  /** Called once the comment and the label are on. */
  onMarked?: () => void;
  /** `false`: comment only. A function: it puts the label on, in place of the blocked label (the hand-back also takes the trigger label off). */
  label?: false | ((target: HandoverTarget) => Promise<void>);
  /** A failed comment or label is thrown instead of logged. */
  strict?: boolean;
}

/** The ledger key of the work on an issue; a dependency bot's pull request has no issue and is kept per pull request ("repo!pr<n>"). */
export function ticketKeyOf(event: ForgeEvent): string {
  return event.bot
    ? botKey(event.repository.full_name, event.pull_request!.number)
    : ticketKey(event.repository.full_name, event.issue.number);
}

/** The pull request of an event, or without one its issue. */
export function targetOf(event: ForgeEvent): HandoverTarget {
  const pull = event.pull_request;
  return {
    repository: event.repository.full_name,
    number: pull?.number ?? event.issue.number,
    pullRequest: !!pull,
    title: event.issue.title,
    url: pull ? pull.html_url : event.issue.html_url,
    ticket: ticketKeyOf(event),
  };
}

const asTarget = (subject: HandoverTarget | ForgeEvent): HandoverTarget =>
  'pullRequest' in subject ? subject : targetOf(subject);

const kindOf = (reason: string): string =>
  reason === 'conflict'
    ? 'conflict'
    : reason === 'failed_run'
      ? 'failed'
      : reason === 'epic_gaps'
        ? 'handover'
        : 'blocked';

/** A message for the human about a target: kind handover, blocked, conflict or failed. Nothing is built when the kind is not wanted. */
export function tellHuman(
  deps: Pick<HandoverDeps, 'config' | 'notifier'>,
  kind: string,
  subject: HandoverTarget | ForgeEvent,
  facts: Partial<Facts> = {},
): void {
  if (!deps.notifier.wants(kind)) return;
  const target = asTarget(subject);
  const link = target.pullRequest
    ? pullUrl(deps.config, target.repository, target.number, target.url)
    : typeof target.url === 'string'
      ? target.url
      : undefined;
  deps.notifier.notify(
    immediateMessage(deps.config.notify.language, kind, {
      repository: target.repository,
      number: target.number,
      title: target.title,
      link,
      ...facts,
    }),
    target.repository,
  );
}

/**
 * Say why on the pull request (or, for an issue, on the issue) and label it for a human. A forge failure is logged and the caller goes on,
 * unless `strict`. Returns whether the comment and the label are on.
 */
export async function handOver(
  deps: HandoverDeps,
  subject: HandoverTarget | ForgeEvent,
  text: string,
  options: HandOverOptions = {},
): Promise<boolean> {
  const { reason = 'other', facts = {}, onMarked, label, strict = false } = options;
  const target = asTarget(subject);
  metrics.inc('forgehands_blocks_total', { reason });
  deps.note(target.ticket ?? ticketKey(target.repository, target.number), { blocked_at: deps.now() });
  tellHuman(deps, kindOf(reason), target, { why: reason, ...facts });
  if (!deps.config.forgeAccess) return false;
  const on = target.pullRequest ? undefined : 'issue';
  try {
    await deps.forge.addComment(target.repository, target.number, mentionOf(deps.config) + text, on);
    if (label === false) {
      // comment only
    } else if (label) {
      await label(target);
    } else {
      const blocked = await deps.forge.findOrCreateLabel(target.repository, deps.config.blockedLabel, '#b60205');
      await deps.forge.addLabels(target.repository, target.number, [blocked], on);
    }
    onMarked?.();
    return true;
  } catch (error) {
    if (strict) throw error;
    deps.logger.error('could not mark the pull request:', (error as Error).message);
    return false;
  }
}
