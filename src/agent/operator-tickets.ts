import type { Notifier } from '../notify/index.ts';
import { immediateMessage } from '../notify/texts.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Logger } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';

/** What the operator tickets need from the dispatcher, read at call time (see ./push-review.ts). */
export interface OperatorTicketsHost {
  readonly config: DirectConfig;
  readonly jobs: Pick<JobStore, 'operatorTickets' | 'persist'>;
  readonly logger: Logger;
  readonly notifier: Notifier;
  readonly now: () => number;
}

/**
 * A ticket labelled OPERATOR_LABEL is a prerequisite only the operator can do. No run starts on it; the human is told once, when ForgeHands
 * first sees it, and the ticket stays in the ledger until it is closed.
 */
export class OperatorTickets {
  private readonly host: OperatorTicketsHost;

  constructor(host: OperatorTicketsHost) {
    this.host = host;
  }

  // A ticket labelled OPERATOR_LABEL: no run, and the human is told once, when ForgeHands first sees it.
  async onOperatorTicket(event: ForgeEvent): Promise<{ status: string }> {
    const repository = event.repository.full_name;
    if (this.noteOperator(repository, event.issue.number, event.issue.title ?? '')) {
      await this.host.jobs.persist(this.host.now());
      this.tellOperator(repository, event.issue.number, event.issue.title ?? '', event.issue.html_url ?? null);
    }
    return { status: 'operator_prerequisite' };
  }

  // Keeps an operator ticket in the ledger until it is closed. True when it was not known before (the human is told then).
  noteOperator(repository: string, number: number, title: string): boolean {
    const key = ticketKey(repository, number);
    if (this.host.jobs.operatorTickets.has(key)) return false;
    this.host.jobs.operatorTickets.set(key, {
      repository,
      issue: number,
      title: title.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 300),
      at: this.host.now(),
    });
    this.host.logger.error(
      repository +
        '#' +
        number +
        ': an operator prerequisite (' +
        this.host.config.operatorLabel +
        '), no run starts on it, the human is told',
    );
    return true;
  }

  // One message to the human (kind handover, reason operator_prerequisite) about an operator ticket.
  tellOperator(repository: string, number: number, title: string, link: string | null): void {
    if (!this.host.notifier.wants('handover')) return;
    this.host.notifier.notify(
      immediateMessage(this.host.config.notify.language, 'handover', {
        repository,
        number,
        title,
        link: link ?? undefined,
        why: 'operator_prerequisite',
      }),
      repository,
    );
  }
}
