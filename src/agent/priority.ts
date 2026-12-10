import type { Config, Job, Logger } from '../types.ts';
import type { JobStore } from '../store/jobs.ts';

// The priority of a queued job from its issue's labels (PRIORITY_LABELS). A label counts only when HUMAN_LOGIN or the control API added it
// (setters recorded by Dispatcher.recordLabels); the highest counting value wins, negative included; 0 when none counts or nothing is configured.
// A label added by someone else is ignored and logged once per issue, label and setter.
// `now` is unused: the dedupe note takes the store's own clock, so a persist does not prune it.
export function priorityOf(job: Job, host: { config: Config; jobs: JobStore; logger: Logger }, _now: number): number {
  const configured = host.config.priorityLabels;
  if (configured.size === 0) return 0;
  const key = String(job.event.repository.full_name).toLowerCase() + '#' + job.event.issue.number;
  const current =
    host.jobs.getLabels(key) ??
    (Array.isArray(job.event.issue.labels)
      ? job.event.issue.labels.map((entry: unknown) =>
          typeof entry === 'string' ? entry : (entry as { name?: unknown } | null)?.name,
        )
      : []);
  const login = 'humanLogin' in host.config ? host.config.humanLogin : null;
  const human = login ? login.toLowerCase() : null;
  const setters = host.jobs.prioritySetters.get(key) ?? {};
  let best: number | null = null;
  for (const raw of current) {
    if (typeof raw !== 'string') continue;
    const label = raw.toLowerCase();
    const value = configured.get(label);
    if (value === undefined) continue;
    const setter = Object.hasOwn(setters, label) ? setters[label] : undefined;
    if (setter === '@control' || (human !== null && setter === human)) {
      if (best === null || value > best) best = value;
      continue;
    }
    const note = 'priority-ignored:' + key + ':' + label + ':' + (setter || 'unknown');
    if (!host.jobs.noted(note)) {
      host.jobs.note(note);
      host.logger.error(
        'priority label ' +
          label +
          ' on ' +
          key +
          ' was added by ' +
          (setter || 'unknown') +
          ', not by HUMAN_LOGIN: ignored',
      );
    }
  }
  return best ?? 0;
}

// The priority a queued job starts with: priorityOf plus aging. Every full PRIORITY_AGING_HOURS it waited adds 10 points, so a low-priority
// ticket is not held behind newer work for ever. Aging never lowers a priority and stops one below the highest configured value, so a
// ticket that waited long does not reach the level of a label. Nothing ages when no PRIORITY_LABELS are set.
export function effectivePriority(
  job: Job,
  host: { config: Config; jobs: JobStore; logger: Logger },
  now: number,
): number {
  const configured = host.config.priorityLabels;
  if (configured.size === 0) return 0;
  const base = priorityOf(job, host, now);
  const steps = Math.floor(Math.max(0, now - job.created) / (host.config.priorityAgingHours * 3600000));
  const cap = Math.max(...configured.values()) - 1;
  return Math.max(base, Math.min(base + 10 * steps, cap));
}

// The priority a waiting ticket lends to the open dependencies it waits for (PRIORITY_INHERIT): a blocker sorts with the ticket it holds back,
// so a dependency of an urgent ticket is not queued behind routine work. A chain of waits passes the value on; the passes are capped so that
// a cycle of waits ends. Only verified local dependencies inherit; the numeric wait list alone cannot identify a repository.
export function inheritedPriorities(
  host: { config: Config; jobs: JobStore; logger: Logger },
  now: number,
): Map<string, number> {
  const inherited = new Map<string, number>();
  if (!host.config.priorityInherit || host.config.priorityLabels.size === 0) return inherited;
  const waiting = host.jobs
    .list('waiting')
    .filter((job) => !job.event.pull_request && job.waiting_for?.length && job.waiting_for_local?.length);
  for (let pass = 0; pass < 10; pass += 1) {
    let changed = false;
    for (const job of waiting) {
      const own = Math.max(
        effectivePriority(job, host, now),
        inherited.get(String(job.event.repository.full_name).toLowerCase() + '#' + job.event.issue.number) ?? -Infinity,
      );
      if (!(own > 0)) continue;
      for (const number of job.waiting_for_local!) {
        if (!job.waiting_for!.includes(number)) continue;
        const key = String(job.event.repository.full_name).toLowerCase() + '#' + number;
        if ((inherited.get(key) ?? -Infinity) < own) {
          inherited.set(key, own);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return inherited;
}
