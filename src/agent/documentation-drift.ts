// The documentation drift report (#1617): a comment with the findings of the documentation check on a green pull request. A factory profile
// selects it through `checks`, DOCUMENTATION_DRIFT_REPORT for every repository. It starts no run, blocks nothing and writes no document.
import type { CheckRegistry } from '../runtime/extensions.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { PinnedCheck } from '../types/factory.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Logger } from '../types.ts';
import { prKey } from '../utils/keys.ts';
import { documentationCheck, type DocumentationCheckOutput, isCurrentHead } from './documentation-check.ts';
import { MAX_FILES, type Merger } from './merge.ts';

const MAX_LISTED = 5;
const MAX_FINDINGS = 10;
const MAX_PATH = 200;

export interface DocumentationDriftHost {
  config: DirectConfig;
  forge: Forge;
  jobs: JobLedger;
  logger: Logger;
  now: () => number;
  merger: Pick<Merger, 'changedFiles' | 'remark'>;
  checks: CheckRegistry;
}

// File names come from the pull request: inside a code span without backticks or control characters they can neither mention nor format.
const code = (value: string): string => '`' + value.replace(/[`\u0000-\u001f\u007f]/g, '_').slice(0, MAX_PATH) + '`';
const listed = (values: string[], max: number, show: (value: string) => string, separator: string): string =>
  values.slice(0, max).map(show).join(separator) +
  (values.length > max ? separator + 'and ' + (values.length - max) + ' more' : '');

export class DocumentationDrift {
  host: DocumentationDriftHost;
  // The heads being looked at right now: a repeated delivery must not pass the ledger check before the first one has noted its comment.
  private running = new Set<string>();

  constructor(host: DocumentationDriftHost) {
    this.host = host;
  }

  /**
   * Called when the review of a green commit is admitted, with the checks its job was admitted with. Best effort: a failure, the time
   * limit or a check that changed since is logged, and the review goes on.
   */
  async report(event: ForgeEvent, pins?: PinnedCheck[]): Promise<void> {
    const { config, jobs } = this.host;
    if (!config.forgeAccess || !event.pull_request || !event.ci) return;
    const pinned = pins?.find(({ id }) => id === documentationCheck.id);
    if (!pinned && !config.documentationDriftReport) return;
    const repository = event.repository.full_name;
    const number = event.pull_request.number;
    const head = event.ci.commit_sha;
    const key = 'documentation-drift:' + prKey(repository, number) + '@' + head;
    if (this.running.has(key) || jobs.noted(key)) return;
    this.running.add(key);
    try {
      // The pin of the job comes first: the switch alone takes the check as it is now.
      await this.look(repository, number, head, key, pinned ?? this.host.checks.select(documentationCheck, 'operator'));
    } catch (error) {
      this.host.logger.error(
        'could not check the documentation of ' + repository + '#' + number + ':',
        (error as Error)?.message,
      );
    } finally {
      this.running.delete(key);
    }
  }

  private async look(repository: string, number: number, head: string, key: string, pinned: PinnedCheck) {
    const { checks, forge, jobs, merger } = this.host;
    // Only reads are handed over, so the check cannot write even by mistake.
    const { findings } = (await checks.run(
      pinned,
      { repository, number, head },
      {
        'forge-read': {
          getPull: (...args) => forge.getPull(...args),
          ...(typeof forge.readFile === 'function' ? { readFile: (...args) => forge.readFile!(...args) } : {}),
          changedFiles: async (...args) => {
            const changed = await merger.changedFiles(...args);
            // A cut-off file list may leave out the very document that was updated.
            if (changed.length >= MAX_FILES) throw new Error('too many changed files');
            return changed;
          },
        },
      },
    )) as DocumentationCheckOutput;
    if (!findings.length) return;
    // The finding is about one commit. A push in the meantime makes it stale, and the next green commit is looked at on its own.
    if (!isCurrentHead(await forge.getPull(repository, number), head)) return;
    const lines = findings.map(
      ({ path, sources, state }) =>
        '- ' +
        code(path) +
        (state === 'missing' ? ' does not exist at this commit' : ' is not changed') +
        '. It describes: ' +
        listed(sources, MAX_LISTED, code, ', '),
    );
    await merger.remark(
      repository,
      number,
      'the documentation may need an update for commit ' +
        head.slice(0, 8) +
        '.\n\n' +
        listed(lines, MAX_FINDINGS, (line) => line, '\n') +
        '\n\nThis is a hint from the `documentation` mappings in `.forgehands/contract.yaml`. It does not block the merge.',
      false,
      true,
    );
    jobs.note(key, this.host.now());
    await jobs.persist(this.host.now());
  }
}
