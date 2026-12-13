import type { Status } from '../server/status.ts';
import { humanWaitRows } from '../server/status.ts';
import type { Dispatcher } from './dispatch.ts';
import { ticketKey, waitGraph } from './waits.ts';

export async function collectIdleBlockers(
  host: Pick<Dispatcher, 'config' | 'jobs' | 'waitKeeper' | 'reminder' | 'operatorWaiting'>,
): Promise<Status['waiting_for_human']> {
  const snapshot = host.jobs.list();
  const indexed = new Map<string, Status['waiting_for_human'][number]>();
  for (const row of humanWaitRows(host.config, host.jobs, [
    ...host.reminder.waiting.values(),
    ...host.operatorWaiting(),
  ])) {
    const key = row.repository.toLowerCase() + '#' + row.issue;
    if (!indexed.has(key)) indexed.set(key, row);
  }

  const graph = waitGraph(snapshot, true);
  const queue = [...new Set(snapshot.filter((job) => job.status === 'waiting').map(ticketKey))];
  const queued = new Set(queue);
  const reached = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const from = queue[cursor];
    for (const target of graph.get(from) ?? []) {
      if (target !== from) reached.add(target);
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
