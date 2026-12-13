import type { Status } from '../server/status.ts';
import { humanWaitRows } from '../server/status.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import type { OperatorEntry } from './operator.ts';
import type { Reminder } from './remind.ts';
import type { WaitKeeper } from './wait-keeper.ts';
import { jobTicketKey, waitGraph } from './waits.ts';

// What the blocker list reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally.
export interface IdleBlockersHost {
  config: DirectConfig;
  jobs: JobStore;
  waitKeeper: Pick<WaitKeeper, 'forgeEdges'>;
  reminder: Pick<Reminder, 'waiting'>;
  operatorWaiting(): OperatorEntry[];
}

export async function collectIdleBlockers(host: IdleBlockersHost): Promise<Status['waiting_for_human']> {
  // The legacy waiting_for list carries bare issue numbers, including numbers from other repositories.
  // Only scheduler-verified local dependencies are authoritative; legacy/unknown edges need a bounded Forgejo read.
  const snapshot = host.jobs.list();
  const live = snapshot.filter((job) => !job.archived_view);
  const knownLive = new Set(live.map(jobTicketKey));
  const archivedOnly = new Set(
    snapshot.filter((job) => job.archived_view && !knownLive.has(jobTicketKey(job))).map(jobTicketKey),
  );
  const graphJobs = live.map((job) => ({
    ...job,
    waiting_for: job.waiting_for?.filter(
      (number) => Number.isSafeInteger(number) && number > 0 && job.waiting_for_local?.includes(number),
    ),
    waiting_for_files: job.waiting_for_files?.filter((number) => Number.isSafeInteger(number) && number > 0),
  }));
  const indexed = new Map<string, Status['waiting_for_human'][number]>();
  for (const row of humanWaitRows(host.config, host.jobs, [
    ...host.reminder.waiting.values(),
    ...host.operatorWaiting(),
  ])) {
    const key = ticketKey(row.repository, row.issue);
    if (!indexed.has(key)) indexed.set(key, row);
  }

  const graph = waitGraph(graphJobs, true);
  const explicit = waitGraph(graphJobs, false);
  const queue = [
    ...new Set(
      live
        .filter((job) => job.status === 'waiting' && !job.waiting_for_run && !job.event.bot && !job.event.pull_request)
        .map(jobTicketKey),
    ),
  ];
  const queued = new Set(queue);
  const reached = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const from = queue[cursor];
    const edges = new Set(graph.get(from));
    if (!explicit.has(from)) {
      try {
        for (const edge of await host.waitKeeper.forgeEdges(from, true)) edges.add(edge);
      } catch {
        // Keep verified ledger results if a downstream adapter or read fails.
      }
    }
    for (const target of edges) {
      if (target === from || archivedOnly.has(target)) continue;
      reached.add(target);
      if (!queued.has(target)) {
        queued.add(target);
        queue.push(target);
      }
    }
  }

  const rows = [...reached].flatMap((key) => {
    const row = indexed.get(key);
    return row ? [row] : [];
  });
  rows.sort((a, b) => a.repository.toLowerCase().localeCompare(b.repository.toLowerCase()) || a.issue - b.issue);
  return rows.slice(0, 10);
}
