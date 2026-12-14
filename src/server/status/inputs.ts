import type { IdleReporter } from '../../agent/idle.ts';
import type { OperatorEntry } from '../../agent/operator.ts';
import type { OperatorInboxEntry } from '../../agent/operator-inbox.ts';
import type { TicketPreflight } from '../../agent/preflight.ts';
import type { Reminder } from '../../agent/remind.ts';
import type { Workspace, WorkspaceState } from '../../agent/workspace.ts';
import type { DryLog } from '../../dry.ts';
import type { JobLedger, JobStore } from '../../store/jobs.ts';
import type { DirectConfig, IdleState } from '../../types.ts';
import { ticketKey } from '../../utils/keys.ts';
import type { HumanWaitInput } from './jobs.ts';
import { workspaceSection } from './workspace.ts';

// What buildStatus reads: plain data, no dispatcher. Everything but config and jobs is optional so a test names only what it looks at.
export interface StatusInputs {
  config: DirectConfig;
  jobs: JobLedger;
  now?: number;
  dry?: DryLog;
  waiting?: HumanWaitInput[];
  workspace?: WorkspaceState | null;
  all?: boolean;
  idle?: IdleState | null;
  decisions?: Map<string, { reason: string; at: number }>;
  preflight?: TicketPreflight | null;
}

// The few dispatcher members the status page needs, so the server does not reach into the dispatcher for them one by one.
export interface StatusHost {
  jobs: JobLedger;
  dry: DryLog;
  now(): number;
  reminder: { waiting: Reminder['waiting'] };
  operatorWaiting(): OperatorEntry[];
  operatorInboxWaiting(): OperatorInboxEntry[];
  workspace: Pick<Workspace, 'state'>;
  idleReporter: Pick<IdleReporter, 'idleState'>;
  merger: { decisions: Map<string, { reason: string; at: number }> };
  preflight: TicketPreflight;
}

// Gathers the inputs from the host. An operator question waits in the inbox as well as in the ledger's operator tickets: the inbox entry is
// shown only for a ticket the operator has not taken over, except for a question, which always shows.
export function statusInputsOf(host: StatusHost, config: DirectConfig, all = false): StatusInputs {
  return {
    config,
    jobs: host.jobs,
    now: host.now(),
    dry: host.dry,
    waiting: [
      ...host.reminder.waiting.values(),
      ...host.operatorWaiting(),
      ...host
        .operatorInboxWaiting()
        .filter(
          (entry) =>
            entry.reason === 'operator_question' ||
            !host.jobs.operatorTickets.has(ticketKey(entry.repository, entry.issue)),
        ),
    ],
    workspace: workspaceSection(host.workspace),
    all,
    idle: host.idleReporter.idleState(),
    decisions: host.merger.decisions,
    preflight: host.preflight,
  };
}
