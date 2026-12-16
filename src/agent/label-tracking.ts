import { prKey, ticketKey } from '../utils/keys.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Json, Logger } from '../types.ts';

const LABEL_CHANGE_ACTIONS = new Set(['label_updated', 'labeled', 'unlabeled', 'label_cleared']);

/** The labels a payload carries, keyed the way the ledger keeps them (a pull request has its own key). Null when the payload is not one of ours. */
export function labelsOfPayload(payload: Json, allowedRepos: Set<string>): { key: string; labels: string[] } | null {
  const name = payload?.repository?.full_name;
  // A pull request has its own labels, kept under its own key.
  const pull = payload?.pull_request && !payload?.issue;
  const subject = pull ? payload.pull_request : payload?.issue;
  const number = subject?.number;
  if (typeof name !== 'string' || !allowedRepos.has(name.toLowerCase()) || !Number.isSafeInteger(number)) return null;
  if (!Array.isArray(subject.labels)) return null;
  return {
    key: pull ? prKey(name, number) : ticketKey(name, number),
    labels: subject.labels
      .map((entry: Json) => (typeof entry === 'string' ? entry : entry?.name))
      .filter((value: unknown): value is string => typeof value === 'string'),
  };
}

/** What the label tracking needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface LabelTrackingHost {
  readonly config: DirectConfig;
  readonly jobs: Pick<
    JobStore,
    'clearPrioritySetter' | 'getLabels' | 'list' | 'persist' | 'setLabels' | 'setPrioritySetter'
  >;
  readonly logger: Logger;
  readonly now: () => number;
  issueKey(event: ForgeEvent): string;
}

/**
 * The labels seen on each issue and pull request, kept in the ledger: a label change says which label was added, and who added a priority
 * label. A trigger label starts a run only when it is new.
 */
export class LabelTracking {
  private readonly host: LabelTrackingHost;

  constructor(host: LabelTrackingHost) {
    this.host = host;
  }

  // The labels last seen on the issue of this payload (null when unknown). Read only.
  labelsBefore(payload: Json, allowedRepos: Set<string>): string[] | null {
    const seen = labelsOfPayload(payload, allowedRepos);
    return seen ? this.host.jobs.getLabels(seen.key) : null;
  }

  // Remember the labels of this payload. Called once an event has been handled, never when handling failed, so that a
  // retried delivery still sees what changed.
  recordLabels(payload: Json, allowedRepos: Set<string>): void {
    const seen = labelsOfPayload(payload, allowedRepos);
    if (!seen) return;
    // Who added a priority label: compared with the snapshot before this event, so an unchanged label keeps its first setter. Only a
    // label-change delivery with a known previous snapshot proves an addition and its actor; a first sight (no snapshot) or another event
    // (an edit, an opened or reopened issue) leaves the label without a setter, so it does not count (see priorityOf). Removals always clear.
    let attributed = false;
    if (this.host.config.priorityLabels.size > 0) {
      const previous = this.host.jobs.getLabels(seen.key);
      const proves = previous !== null && LABEL_CHANGE_ACTIONS.has(String(payload?.action ?? ''));
      const before = new Set((previous ?? []).map((name) => name.toLowerCase()));
      const now = new Set(seen.labels.map((name) => name.toLowerCase()));
      const sender = String(payload?.sender?.login || '').toLowerCase();
      for (const name of now) {
        if (proves && this.host.config.priorityLabels.has(name) && !before.has(name))
          attributed = this.host.jobs.setPrioritySetter(seen.key, name, sender) || attributed;
      }
      for (const name of before) {
        if (!now.has(name)) attributed = this.host.jobs.clearPrioritySetter(seen.key, name) || attributed;
      }
    }
    const changed = this.host.jobs.setLabels(seen.key, seen.labels, this.host.now());
    if (changed || attributed) {
      this.host.jobs
        .persist(this.host.now())
        .catch((error) => this.host.logger.error('persist failed:', error.message));
    }
  }

  // Which trigger label does this event start a run for? A label change on an existing issue does not say which label
  // was added, so it is the trigger labels that are new compared with the last labels seen on the issue. Without that
  // knowledge it is the first trigger label that never ran.
  pickLabel(event: ForgeEvent): string | undefined {
    if (!event.label_event) return event.label;
    const base = this.host.issueKey(event);
    const kind = event.pull_request ? 'pull_request' : 'issue';
    const present = [...this.host.config.routes.keys()].filter(
      (label) => (this.host.config.routes.get(label)?.kind || 'issue') === kind && event.issue.labels.includes(label),
    );
    const previous = event.previous_labels;
    if (Array.isArray(previous)) return present.find((label) => !previous.includes(label));
    return present.find((label) => !this.host.jobs.list().some((job) => job.key === base + ':' + label));
  }
}
