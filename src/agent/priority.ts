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
  const current = host.jobs.getLabels(key)
    ?? (Array.isArray(job.event.issue.labels) ? job.event.issue.labels.map((entry: unknown) => typeof entry === 'string' ? entry : (entry as { name?: unknown } | null)?.name) : []);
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
      host.logger.error('priority label ' + label + ' on ' + key + ' was added by ' + (setter || 'unknown') + ', not by HUMAN_LOGIN: ignored');
    }
  }
  return best ?? 0;
}
