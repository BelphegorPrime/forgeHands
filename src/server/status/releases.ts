import type { TicketJournal, TicketRecord } from '../../release/ticket-journal.ts';

/** One release of the label flow as /status shows it: `state` is the end-to-end result when there is one, else the stage. */
export interface ReleaseStatus {
  repository: string;
  tag: string;
  version: string | null;
  state: string;
  stage: string;
  updated_at: string;
}

// The stage of a release, from the journal's state. A tag with no artifact check is `tagged`; a missing or unverified artifact is named so.
function releaseStageOf(row: TicketRecord): string {
  switch (row.state) {
    case 'tagged':
    case 'released':
      return 'tagged';
    case 'awaiting_artifact':
      return 'awaiting artifact';
    case 'artifact_verified':
      return 'artifact found';
    case 'deployment_proposed':
      return 'deployment proposed';
    case 'artifact_timeout':
      return 'artifact missing';
    case 'artifact_mismatch':
      return 'artifact mismatch';
    case 'deployment_blocked':
      return 'deployment blocked';
  }
}

// The newest releases of the instance, bounded. A journal that cannot be read gives null, not an empty list.
export async function releasesStatus(
  journal: TicketJournal,
  instance: string,
  limit = 20,
): Promise<ReleaseStatus[] | null> {
  let rows: TicketRecord[];
  try {
    rows = await journal.all(instance);
  } catch {
    return null;
  }
  return rows
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map((row) => {
      const stage = releaseStageOf(row);
      const result = row.endToEnd?.result;
      return {
        repository: row.repository,
        tag: row.tag,
        version: row.version ?? null,
        state: result === 'green' ? 'end-to-end green' : result === 'red' ? 'end-to-end red' : stage,
        stage,
        updated_at: new Date(row.updatedAt).toISOString(),
      };
    });
}
