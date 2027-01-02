import type { DirectConfig, Job } from '../types.ts';

/** The labels could not be read: the job is held until they can. */
export const LABELS_UNREADABLE = 'unreadable';
/** A held job is looked at again after this time, so each costs one forge read a minute. */
export const HELD_CHECK_MS = 60_000;

/** What the status page and the queue say about a held job. */
export const heldText = (heldBy: string): string =>
  heldBy === LABELS_UNREADABLE ? 'the labels of the ticket cannot be read' : 'held: label ' + heldBy + ' is on';

type HoldLabels = Pick<DirectConfig, 'blockedLabel' | 'holdLabel' | 'operatorLabel'>;

/**
 * The label that keeps a run on a ticket from starting, judged on the labels the ticket has now, or null. A job can wait for days, and the
 * labels were last read when its own event came in, so a stop that a human set in the meantime is only seen here.
 */
export function holdingLabel(job: Job, labels: readonly string[], config: HoldLabels): string | null {
  for (const name of [config.holdLabel, config.operatorLabel]) if (labels.includes(name)) return name;
  if (!labels.includes(config.blockedLabel)) return null;
  // A retry of a decision has its own check of the block (see decision-workflow.ts).
  if (job.decision_id) return null;
  // A run asked for on a ticket that was blocked already (a human's comment, a scope approval) starts over that block on purpose.
  return job.event.issue.labels?.includes(config.blockedLabel) ? null : config.blockedLabel;
}
