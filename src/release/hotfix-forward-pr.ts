import { prepareHotfixForwardPort } from './hotfix-forward-port.ts';

type PortPlan = Extract<ReturnType<typeof prepareHotfixForwardPort>, { status: 'planned' }>;
interface ForwardPull {
  number: number;
  repository: string;
  source: string;
  destination: string;
  headSha: string;
  sourceMerge: string;
}

interface Writer {
  /** Return every matching PR, including closed ones; failures must throw, not look absent. */
  find(repository: string, branch: string): Promise<ForwardPull[]>;
  defaultTip(repository: string, defaultBranch: string): Promise<string>;
  /** Create-only branch from exact pinned destination, or return the existing matching commit.
   * The writer must prove both parent and patch, not trust a commit message alone. On replay, do not create a branch. */
  ensureBranch(repository: string, plan: PortPlan, allowCreate: boolean): Promise<string>;
  createDraft(
    repository: string,
    input: { source: string; destination: string; title: string; body: string },
  ): Promise<void>;
}

const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const objectId = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);

/** Only proposes the return of a verified merge. Never force-pushes, merges or closes tickets. */
export async function proposeHotfixForwardPort(input: {
  repository: string;
  issue: number;
  verifiedMerge: Parameters<typeof prepareHotfixForwardPort>[0];
  writer: Writer;
}) {
  const { repository, issue, verifiedMerge, writer } = input;
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository) || !Number.isSafeInteger(issue) || issue < 1)
    return blocked('forward_port_invalid_evidence');
  const plan = prepareHotfixForwardPort(verifiedMerge);
  if (plan.status !== 'planned') return plan;
  try {
    const matches = (pull: ForwardPull) =>
      Number.isSafeInteger(pull.number) &&
      pull.number > 0 &&
      pull.repository === repository &&
      pull.source === plan.branch &&
      pull.destination === plan.destination &&
      pull.sourceMerge === plan.sourceSha &&
      objectId(pull.headSha);
    const previous = await writer.find(repository, plan.branch);
    if (previous.length > 1 || previous.some((pull) => !matches(pull))) return blocked('forward_port_pull_conflict');
    if ((await writer.defaultTip(repository, plan.destination)) !== plan.destinationSha)
      return blocked('forward_port_refs_changed');
    // Validate before trusting a read-back or using a branch left behind by a timed-out create.
    const head = await writer.ensureBranch(repository, plan, previous.length === 0);
    if (!objectId(head)) return blocked('forward_port_branch_unverified');
    if (previous.length === 1)
      return previous[0].headSha === head
        ? ({ status: 'already_proposed', pullNumber: previous[0].number } as const)
        : blocked('forward_port_pull_conflict');
    if ((await writer.defaultTip(repository, plan.destination)) !== plan.destinationSha)
      return blocked('forward_port_refs_changed');

    try {
      await writer.createDraft(repository, {
        source: plan.branch,
        destination: plan.destination,
        title: 'WIP: Forward-port hotfix #' + verifiedMerge.pullNumber,
        body:
          'Forward-port of #' +
          verifiedMerge.pullNumber +
          ' for #' +
          issue +
          '.\n\n' +
          'Source merge: `' +
          plan.sourceSha +
          '`\n' +
          'Target base: `' +
          plan.destinationSha +
          '`\n\n' +
          'Review this draft and its CI before merging. This proposal does not close the originating ticket.',
      });
    } catch {
      // The write may have succeeded. Reconcile from the forge and never issue a blind second create.
    }
    const after = await writer.find(repository, plan.branch);
    if (after.length !== 1 || !matches(after[0]) || after[0].headSha !== head)
      return blocked('forward_port_pull_unverified');
    return { status: 'proposed', pullNumber: after[0].number } as const;
  } catch {
    return blocked('forward_port_unavailable');
  }
}
