// The documentation check (#1620, the comparison of #1617): which documents the repository contract maps to changed files were not changed,
// or do not exist. It only reads, through the port the registry hands it, and returns findings; documentation-drift.ts writes the comment.
import type { ForgeReads, WorkflowCheck } from '../runtime/extensions.ts';
import type { PullRequest } from '../types/forge.ts';
import { readRepoContract, type RepoContract } from './repo-contract.ts';

export type DriftSource = {
  path: string;
  /** The changed files the document describes. */
  sources: string[];
};
export type DocumentationFinding = DriftSource & { state: 'missing' | 'unchanged' };
export type DocumentationCheckInput = { repository: string; number: number; head: string };
export type DocumentationCheckOutput = { findings: DocumentationFinding[] };

// A mapped path names a file, or a folder with everything below it.
const within = (file: string, mapped: string): boolean => file === mapped || file.startsWith(mapped + '/');

/** The mapped documents whose sources changed, split by whether the document (or a file below it) changed too. */
export function mappedDocuments(
  documentation: RepoContract['documentation'],
  changed: string[],
): { touched: DriftSource[]; untouched: DriftSource[] } {
  const touched: DriftSource[] = [];
  const untouched: DriftSource[] = [];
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

/** Is the commit still the head of an open pull request? A finding about any other commit is stale. */
export const isCurrentHead = (pr: PullRequest | null, head: string): boolean =>
  pr !== null && pr.state === 'open' && !pr.merged && pr.head?.sha === head;

// A folder or a failed read is not proof that the document is gone.
async function missing(forge: ForgeReads, repository: string, path: string, head: string): Promise<boolean> {
  try {
    return (await forge.readFile!(repository, path, head)) === null;
  } catch {
    return false;
  }
}

async function compare(
  { repository, number, head }: DocumentationCheckInput,
  forge: ForgeReads,
  signal: AbortSignal,
): Promise<DocumentationFinding[]> {
  if (typeof forge.readFile !== 'function') return [];
  const pr = await forge.getPull(repository, number);
  if (!pr || !isCurrentHead(pr, head)) return [];
  // The mappings of the base branch count, never those the pull request brings along.
  const read = await readRepoContract({ readFile: forge.readFile }, repository, pr.base?.sha ?? '');
  if (read.status === 'invalid') throw new Error('contract ' + read.reason);
  if (read.status !== 'valid' || !read.contract.documentation.length) return [];
  signal.throwIfAborted();
  const { touched, untouched } = mappedDocuments(
    read.contract.documentation,
    await forge.changedFiles(repository, number),
  );
  const findings: DocumentationFinding[] = [];
  for (const source of [...untouched, ...touched]) {
    // The run is already given up at the time limit, so no further read is made for it.
    signal.throwIfAborted();
    const gone = await missing(forge, repository, source.path, head);
    // A document that was changed and still exists is what the mapping asks for.
    if (gone || !touched.includes(source)) findings.push({ ...source, state: gone ? 'missing' : 'unchanged' });
  }
  return findings;
}

/** Raise the version when the comparison itself changes: a run that was admitted with the older one is then refused, not run differently. */
export const documentationCheck: WorkflowCheck = {
  id: 'documentation-drift',
  version: 1,
  inputs: ['repository', 'number', 'head'],
  outputs: ['findings'],
  capabilities: ['forge-read'],
  timeoutMs: 60_000,
  async run(input, signal, ports): Promise<DocumentationCheckOutput> {
    const { repository, number, head } = (input ?? {}) as Partial<DocumentationCheckInput>;
    if (typeof repository !== 'string' || !Number.isSafeInteger(number) || typeof head !== 'string')
      throw new Error('the documentation check needs a repository, a pull request number and a commit');
    if (!ports['forge-read']) throw new Error('the documentation check needs to read the forge');
    return { findings: await compare({ repository, number: number as number, head }, ports['forge-read'], signal) };
  },
};
