// The documentation drift report (DOCUMENTATION_DRIFT_REPORT, #1617): a comment on a green pull request that changes files the repository
// contract maps to a document, but not the document. It starts no run, blocks nothing and never writes a document.
import type { JobLedger } from '../store/jobs.ts';
import type { Forge, PullRequest } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Logger } from '../types.ts';
import { prKey } from '../utils/keys.ts';
import { MAX_FILES, type Merger } from './merge.ts';
import { readRepoContract, type RepoContract } from './repo-contract.ts';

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
}

export interface DriftFinding {
  path: string;
  /** The changed files the document describes. */
  sources: string[];
}

// A mapped path names a file, or a folder with everything below it.
const within = (file: string, mapped: string): boolean => file === mapped || file.startsWith(mapped + '/');

/** The mapped documents whose sources changed, split by whether the document (or a file below it) changed too. */
export function mappedDocuments(
  documentation: RepoContract['documentation'],
  changed: string[],
): { touched: DriftFinding[]; untouched: DriftFinding[] } {
  const touched: DriftFinding[] = [];
  const untouched: DriftFinding[] = [];
  for (const { path, covers } of documentation) {
    // A document inside a folder it covers is no source of itself.
    const sources = [...new Set(changed)].filter(
      (file) => !within(file, path) && covers.some((mapped) => within(file, mapped)),
    );
    if (!sources.length) continue;
    (changed.some((file) => within(file, path)) ? touched : untouched).push({ path, sources });
  }
  return { touched, untouched };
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

  /** Called when the review of a green commit is admitted. Best effort: a failure is logged and the review goes on. */
  async report(event: ForgeEvent): Promise<void> {
    const { config, jobs } = this.host;
    if (!config.documentationDriftReport || !config.forgeAccess || !event.pull_request || !event.ci) return;
    const repository = event.repository.full_name;
    const number = event.pull_request.number;
    const head = event.ci.commit_sha;
    const key = 'documentation-drift:' + prKey(repository, number) + '@' + head;
    if (this.running.has(key) || jobs.noted(key)) return;
    this.running.add(key);
    try {
      await this.look(repository, number, head, key);
    } catch (error) {
      this.host.logger.error(
        'could not check the documentation of ' + repository + '#' + number + ':',
        (error as Error)?.message,
      );
    } finally {
      this.running.delete(key);
    }
  }

  private async look(repository: string, number: number, head: string, key: string): Promise<void> {
    const { forge, jobs, logger, merger } = this.host;
    if (typeof forge.readFile !== 'function') return;
    const current = (pr: PullRequest | null): boolean =>
      pr !== null && pr.state === 'open' && !pr.merged && pr.head?.sha === head;
    const pr = await forge.getPull(repository, number);
    if (!current(pr)) return;
    // The mappings of the base branch count, never those the pull request brings along.
    const read = await readRepoContract(forge, repository, pr.base?.sha ?? '');
    if (read.status === 'invalid')
      logger.error('no documentation check of ' + repository + '#' + number + ': contract ' + read.reason);
    if (read.status !== 'valid' || !read.contract.documentation.length) return;
    const changed = await merger.changedFiles(repository, number);
    // A cut-off file list may leave out the very document that was updated.
    if (changed.length >= MAX_FILES) {
      logger.error('no documentation check of ' + repository + '#' + number + ': too many changed files');
      return;
    }
    const { touched, untouched } = mappedDocuments(read.contract.documentation, changed);
    const lines: string[] = [];
    for (const finding of [...untouched, ...touched]) {
      const gone = await this.missing(repository, finding.path, head);
      // A document that was changed and still exists is what the mapping asks for.
      if (!gone && touched.includes(finding)) continue;
      lines.push(
        '- ' +
          code(finding.path) +
          (gone ? ' does not exist at this commit' : ' is not changed') +
          '. It describes: ' +
          listed(finding.sources, MAX_LISTED, code, ', '),
      );
    }
    if (!lines.length) return;
    // The finding is about one commit. A push in the meantime makes it stale, and the next green commit is looked at on its own.
    if (!current(await forge.getPull(repository, number))) return;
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

  // A folder or a failed read is not proof that the document is gone.
  private async missing(repository: string, path: string, head: string): Promise<boolean> {
    try {
      return (await this.host.forge.readFile!(repository, path, head)) === null;
    } catch {
      return false;
    }
  }
}
