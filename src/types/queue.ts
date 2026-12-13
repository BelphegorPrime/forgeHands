export interface QueueEntry {
  issue: number;
  title: string;
  url: string | null;
  kind: string;
  priority: number;
  priority_source: string | null;
  root: number;
  queued_since: string;
  reason: string | null;
}

export interface QueueView {
  repository: string;
  running: QueueEntry[];
  startable: QueueEntry[];
  waiting: QueueEntry[];
}
