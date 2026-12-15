import { replaceDeploymentPin } from './deployment-pin.ts';

export interface VerifiedReleaseReceipt {
  status: 'recorded' | 'already_recorded';
  release: number;
  tag: string;
  commitSha: string;
  image: string;
  digest: string;
  source?: { issue?: number; changelogLine: number };
}

export interface DeploymentDraftPolicy {
  enabled: boolean;
  repository: string;
  /** The repository the release came from (owner/name). The draft never targets it: it is the source, not the deployment. */
  sourceRepository: string;
  /** The web address of the source repository (https://host/owner/name), used for the links in the draft body. */
  sourceUrl: string;
  base: string;
  path: string;
  image: string;
  previousPin: string;
}

interface BranchEvidence {
  sha: string;
  parent: string;
  changes: readonly { path: string; content: string; mode: string }[];
}

interface DraftEvidence {
  number: number;
  head: string;
  headSha: string;
  base: string;
  repository: string;
  title: string;
  body: string;
  open: boolean;
  draft: boolean;
}

/** Bound to a single configured infrastructure repository. Branch creation must refuse existing refs atomically. */
export interface DeploymentDraftForge {
  repository: string;
  readTip(base: string): Promise<string>;
  readFile(commit: string, path: string): Promise<{ mode: string; content: string }>;
  inspectBranch(branch: string): Promise<BranchEvidence | null>;
  createBranch(branch: string, parent: string, path: string, content: string): Promise<void>;
  findPulls(head: string, base: string): Promise<readonly DraftEvidence[]>;
  createDraft(input: { head: string; base: string; title: string; body: string }): Promise<void>;
}

const commit = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const block = (reason: string) => ({ status: 'blocked', reason }) as const;
const safeSegment = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** This step can only propose an immutable pin. It cannot merge, deploy, roll back or update an existing draft. */
export async function proposeDeploymentDraft(
  receipt: VerifiedReleaseReceipt,
  policy: DeploymentDraftPolicy,
  forge: DeploymentDraftForge,
) {
  if (!policy.enabled) return { status: 'disabled' } as const;
  if (
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(policy.repository) ||
    policy.repository !== forge.repository ||
    policy.repository === policy.sourceRepository ||
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(policy.sourceRepository) ||
    !/^https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+$/.test(policy.sourceUrl) ||
    !safeSegment.test(policy.base) ||
    policy.base.includes('..') ||
    policy.base.endsWith('.') ||
    policy.base.endsWith('.lock') ||
    !/\.ya?ml$/.test(policy.path) ||
    !policy.path.split('/').every((segment) => safeSegment.test(segment))
  )
    return block('invalid_deployment_policy');
  if (
    !['recorded', 'already_recorded'].includes(receipt.status) ||
    !Number.isSafeInteger(receipt.release) ||
    receipt.release <= 0 ||
    !/^v\d{1,9}\.\d{1,9}\.\d{1,9}(?:-rc\.[1-9]\d{0,8})?$/.test(receipt.tag) ||
    !commit(receipt.commitSha) ||
    receipt.image !== policy.image ||
    !/^sha256:[a-f0-9]{64}$/.test(receipt.digest)
  )
    return block('invalid_deployment_release_receipt');

  const sourceProof = receipt.source;
  if (
    sourceProof &&
    (!Number.isSafeInteger(sourceProof.changelogLine) ||
      sourceProof.changelogLine < 1 ||
      (sourceProof.issue !== undefined && (!Number.isSafeInteger(sourceProof.issue) || sourceProof.issue < 1)))
  )
    return block('invalid_deployment_release_source');

  const sourceRepo = policy.sourceUrl;
  const backlinks = sourceProof
    ? [
        ...(sourceProof.issue ? ['Release request: ' + sourceRepo + '/issues/' + sourceProof.issue] : []),
        'Changelog: ' + sourceRepo + '/src/commit/' + receipt.commitSha + '/CHANGELOG.md#L' + sourceProof.changelogLine,
      ].join('\n') + '\n\n'
    : '';
  const branch = 'deploy/release/' + receipt.tag;
  const title = 'WIP: Pin ' + receipt.image + ' for ' + receipt.tag;
  const body =
    'Verified release record: ' +
    receipt.release +
    '\n' +
    'Release commit: ' +
    receipt.commitSha +
    '\n' +
    'Verified image: ' +
    receipt.image +
    '@' +
    receipt.digest +
    '\n\n' +
    backlinks +
    'Review and merge separately. Rollback: restore the previous image pin: ' +
    policy.previousPin;

  try {
    const source = await forge.readTip(policy.base);
    if (!commit(source)) return block('invalid_deployment_base');
    const original = await forge.readFile(source, policy.path);
    if (original.mode !== '100644') return block('invalid_deployment_file');
    const update = replaceDeploymentPin(original.content, {
      image: receipt.image,
      digest: receipt.digest,
      previousPin: policy.previousPin,
    });
    if (update.status !== 'planned') return update;

    return await reconcileDeploymentDraft(
      { base: policy.base, source, path: policy.path, branch, title, body, content: update.file },
      forge,
    );
  } catch {
    return block('deployment_evidence_unavailable');
  }
}

interface DeploymentDraftPlan {
  base: string;
  source: string;
  path: string;
  branch: string;
  title: string;
  body: string;
  content: string;
}

/** Internal adapter reconciliation for a single-file proposal already validated by its caller. */
export async function reconcileDeploymentDraft(
  { base, source, path, branch, title, body, content }: DeploymentDraftPlan,
  forge: DeploymentDraftForge,
  beforeWrite: () => Promise<boolean> = async () => true,
) {
  try {
    const matchesBranch = (found: BranchEvidence | null): found is BranchEvidence =>
      !!found &&
      commit(found.sha) &&
      found.sha !== source &&
      found.parent === source &&
      found.changes.length === 1 &&
      found.changes[0].path === path &&
      found.changes[0].mode === '100644' &&
      found.changes[0].content === content;
    if (!(await beforeWrite())) return block('deployment_authorization_changed');
    let observed = await forge.inspectBranch(branch);
    if (observed && !matchesBranch(observed)) return block('deployment_branch_conflict');
    if (!observed) {
      if ((await forge.findPulls(branch, base)).length) return block('deployment_draft_conflict');
      if ((await forge.readTip(base)) !== source) return block('deployment_base_moved');
      if (!(await beforeWrite())) return block('deployment_authorization_changed');
      try {
        await forge.createBranch(branch, source, path, content);
      } catch {
        // A lost response is ambiguous. Read back once; never try a second write.
      }
      observed = await forge.inspectBranch(branch);
    }
    if (!matchesBranch(observed)) return block('deployment_branch_unconfirmed');
    const headSha = observed.sha;

    const matchesDraft = (pr: DraftEvidence): boolean =>
      Number.isSafeInteger(pr.number) &&
      pr.number > 0 &&
      pr.open &&
      pr.draft &&
      pr.head === branch &&
      pr.headSha === headSha &&
      pr.base === base &&
      pr.repository === forge.repository &&
      pr.title === title &&
      pr.body === body;
    const existing = await forge.findPulls(branch, base);
    if (existing.length) {
      return existing.length === 1 && matchesDraft(existing[0])
        ? ({ status: 'already_open', pullRequest: existing[0].number, branch } as const)
        : block('deployment_draft_conflict');
    }
    if ((await forge.readTip(base)) !== source) return block('deployment_base_moved');
    if ((await forge.inspectBranch(branch))?.sha !== headSha) return block('deployment_branch_moved');
    if (!(await beforeWrite())) return block('deployment_authorization_changed');
    let acknowledged = false;
    try {
      await forge.createDraft({ head: branch, base: base, title, body });
      acknowledged = true;
    } catch {
      // Do not create a second PR if the first request reached the forge.
    }
    const created = await forge.findPulls(branch, base);
    return created.length === 1 && matchesDraft(created[0])
      ? ({ status: acknowledged ? 'opened' : 'already_open', pullRequest: created[0].number, branch } as const)
      : block('deployment_draft_unconfirmed');
  } catch {
    return block('deployment_evidence_unavailable');
  }
}
