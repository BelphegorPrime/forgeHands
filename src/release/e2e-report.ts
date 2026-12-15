import { runIsGreen } from '../e2e/verdict.ts';
import type { Forge } from '../types/forge.ts';
import type { E2eRecord } from '../types.ts';
import { releasedStates, type TicketJournal, type TicketRecord } from './ticket-journal.ts';

// How often the releases are looked at. A pass reads the journal and the ledger; the forge is only written to when a result is new.
const reportIntervalMs = 60_000;

/** Where the result goes: the closing issue of the release (a hand-over when red), or the release pull request when there is none. */
interface ReportTarget {
  repository: string;
  number: number;
  pullRequest: boolean;
}

export interface E2eReportDeps {
  journal: TicketJournal;
  instance: string;
  /** FORGEHANDS_REPOSITORY (lower case): the only repository whose releases get a result. */
  repository: string;
  /** The version this ForgeHands runs (package.json). A release is reported only when it is this version. */
  version: string;
  /** The last completed end-to-end run (the ledger's record), or undefined. */
  latestRun: () => E2eRecord | undefined;
  forge: Pick<Forge, 'addComment' | 'listComments'>;
  /** The one hand-over of the service (handOver, strict): it comments with the mention and labels the release for a human. */
  handOver: (target: ReportTarget, text: string) => Promise<unknown>;
  /** DRY_RUN for the repository: nothing is written. */
  dry: boolean;
  logger: { error(...args: unknown[]): void; log?(...args: unknown[]): void };
}

/**
 * The end-to-end result of ForgeHands' own release, once it runs the released version: green is one comment on the closing issue, red is
 * one hand-over with the failed scenarios. Each release gets its result once; a comment whose answer was lost is read back, not sent again.
 */
export class ReleaseE2eReport {
  private readonly deps: E2eReportDeps;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<number> | null = null;

  constructor(deps: E2eReportDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.run();
    }, reportIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass at a time; never rejects. */
  run(): Promise<number> {
    if (!this.running) {
      this.running = this.pass()
        .catch((error) => {
          this.deps.logger.error('release end-to-end report failed:', (error as Error).message);
          return 0;
        })
        .finally(() => {
          this.running = null;
        });
    }
    return this.running;
  }

  /** Reports every release of this version that has no result yet and has a completed run; resolves to how many were reported. */
  async pass(): Promise<number> {
    const { deps } = this;
    const run = deps.latestRun();
    if (!run || run.version !== deps.version || run.error !== null || deps.dry) return 0;
    const result = runIsGreen(run) ? 'green' : 'red';
    const rows = (await deps.journal.all(deps.instance)).filter(
      (row) =>
        row.repository.toLowerCase() === deps.repository &&
        row.version === deps.version &&
        releasedStates.has(row.state) &&
        row.endToEnd?.state !== 'sent',
    );
    let reported = 0;
    for (const row of rows) {
      try {
        await this.report(row, run, result);
        reported++;
      } catch (error) {
        deps.logger.error('end-to-end result of ' + row.tag + ' not reported:', (error as Error).message);
      }
    }
    return reported;
  }

  private async report(row: TicketRecord, run: E2eRecord, result: 'green' | 'red'): Promise<void> {
    const { deps } = this;
    const target: ReportTarget | null =
      row.ticket !== undefined
        ? { repository: row.repository, number: row.ticket, pullRequest: false }
        : row.pullRequest !== undefined
          ? { repository: row.repository, number: row.pullRequest, pullRequest: true }
          : null;
    // A release without an issue or pull request has nowhere to report; the journal still keeps it.
    if (!target) return;
    const marker = '<!-- forgehands-e2e:' + row.commitSha + ' -->';
    const { updatedAt: _, ...rest } = row;
    // A lost answer: the comment may be on the forge already, so the marker is looked for before anything is sent again.
    if (row.endToEnd?.state === 'sending') {
      const comments = await deps.forge.listComments(
        target.repository,
        target.number,
        100,
        target.pullRequest ? undefined : 'issue',
      );
      if (comments.some((comment) => typeof comment.body === 'string' && comment.body.includes(marker))) {
        await deps.journal.write(deps.instance, { ...rest, endToEnd: { result: row.endToEnd.result, state: 'sent' } });
        return;
      }
    }
    await deps.journal.write(deps.instance, { ...rest, endToEnd: { result, state: 'sending' } });
    const text = resultText(row, run, result) + '\n\n' + marker;
    if (result === 'green') {
      await deps.forge.addComment(target.repository, target.number, text, target.pullRequest ? undefined : 'issue');
    } else {
      await deps.handOver(target, text);
    }
    await deps.journal.write(deps.instance, { ...rest, endToEnd: { result, state: 'sent' } });
    deps.logger.log?.('end-to-end result of ' + row.tag + ': ' + result);
  }
}

// The words of the result. Only ForgeHands' own scenario names go in: the reasons of a failure stay in the ledger and the status page.
function resultText(row: TicketRecord, run: E2eRecord, result: 'green' | 'red'): string {
  const head = 'End-to-end result of ' + row.tag + ' (ForgeHands ' + run.version + '): ' + result + '.';
  if (result === 'green') {
    return head + ' Scenarios held: ' + run.results.map((scenario) => scenario.scenario).join(', ') + '.';
  }
  const failed = run.results.filter(
    (scenario) => !scenario.ok || scenario.inconclusive || scenario.cleanup === 'failed',
  );
  return (
    head +
    ' The release is not changed; a human decides. Failed or inconclusive: ' +
    (failed.length
      ? failed.map((scenario) => scenario.scenario).join(', ')
      : 'none listed (the suite did not finish)') +
    '.'
  );
}
