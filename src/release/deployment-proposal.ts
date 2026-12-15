import type { Compare, FileAt, FileWrite, Forge, PullRequest } from '../types/forge.ts';
import type { ReleaseRepoSettings } from '../types.ts';
import { pinTemplateParts, planPinUpdate } from './deployment-pin.ts';

/** A proven artifact of the release, as the watch read it: the digest of a container, the integrity of an npm package. */
export type ProvenArtifact =
  | { kind: 'container'; image: string; digest: string }
  | { kind: 'npm'; package: string; version: string; integrity: string };

export interface DeploymentProposalInput {
  /** The source repository (owner/name) of the release. */
  repository: string;
  pullRequest: number;
  version: string;
  tag: string;
  commitSha: string;
  changelogPath: string;
  settings: ReleaseRepoSettings;
  artifact: ProvenArtifact;
  /** The web address of the forge (FORGE_URL), for the links in the pull request body. */
  forgeUrl?: string;
}

export type DeploymentOutcome =
  | { status: 'opened' | 'already_open'; repository: string; pullRequest: number; branch: string }
  | { status: 'already_pinned' }
  | { status: 'retry'; reason: string }
  | { status: 'blocked'; reason: string };

/** The forge calls a proposal needs. Every one goes through the Forge interface, so DRY_RUN applies to the writes. */
export type DeploymentForge = Required<
  Pick<
    Forge,
    | 'getRepository'
    | 'branchTip'
    | 'readFile'
    | 'commitParents'
    | 'compare'
    | 'writeFile'
    | 'pullsByHead'
    | 'createPull'
  >
>;

export function deploymentForgeOf(forge: Forge): DeploymentForge | null {
  const { getRepository, branchTip, readFile, commitParents, compare, writeFile, pullsByHead, createPull } = forge;
  if (!getRepository || !readFile || !commitParents || !writeFile || !pullsByHead || !createPull) return null;
  return {
    getRepository: getRepository.bind(forge),
    branchTip: branchTip.bind(forge),
    readFile: readFile.bind(forge),
    commitParents: commitParents.bind(forge),
    compare: compare.bind(forge),
    writeFile: writeFile.bind(forge),
    pullsByHead: pullsByHead.bind(forge),
    createPull: createPull.bind(forge),
  };
}

const fullSha = /^[0-9a-f]{40}$/;
const repoName = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/;
const branchName = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const scopeName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const tagName = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/;
const maxFileBytes = 512 * 1024;

const blocked = (reason: string): DeploymentOutcome => ({ status: 'blocked', reason });

/**
 * Proposes one pin change in the deployment repository: a branch that differs from the base in the pin line only, and one pull request
 * for it. The pull request is never merged here; a human merges it. Every write is read back, and a lost answer is never sent again:
 * the caller's next pass finds the branch or the pull request that exists and either adopts it or stops.
 */
export async function proposeDeploymentPin(
  input: DeploymentProposalInput,
  forge: DeploymentForge,
): Promise<DeploymentOutcome> {
  const { deployment } = input.settings;
  if (!deployment) return blocked('deployment_not_configured');
  const repository = deployment.repository.toLowerCase();
  if (repository === input.repository.toLowerCase()) return blocked('deployment_is_source');
  if (!repoName.test(repository) || !tagName.test(input.tag) || !fullSha.test(input.commitSha))
    return blocked('invalid_deployment_request');
  const template = deployment.pinPattern;
  if (!pinTemplateParts(template)) return blocked('invalid_deployment_pin');

  const stack = deployment.file
    .split('/')
    .pop()!
    .replace(/\.[a-z]+$/, '');
  const name =
    input.artifact.kind === 'container'
      ? input.artifact.image.split('/').pop()!
      : input.artifact.package.split('/').pop()!;
  if (!scopeName.test(stack) || !scopeName.test(name)) return blocked('deployment_title_invalid');
  const title = `feat(${stack}): ${name} v${input.version}`;
  const branch = 'deploy/release/' + input.tag;
  if (!branchName.test(branch) || branch.includes('..')) return blocked('invalid_deployment_branch');

  try {
    const base = (await forge.getRepository(repository)).default_branch;
    if (!branchName.test(base) || base.includes('..') || base.endsWith('.lock'))
      return blocked('invalid_deployment_base');
    const baseSha = await forge.branchTip(repository, base);
    if (!baseSha || !fullSha.test(baseSha)) return blocked('deployment_base_missing');
    const original = await forge.readFile(repository, deployment.file, baseSha);
    if (!original) return blocked('deployment_file_missing');
    const bytes = Buffer.from(original.content, 'base64');
    if (bytes.length > maxFileBytes || bytes.includes(0)) return blocked('unsupported_deployment_file');
    const text = bytes.toString('utf8');

    const plan = planPinUpdate(
      text,
      template,
      input.artifact.kind === 'container'
        ? { kind: 'container', image: input.artifact.image, digest: input.artifact.digest }
        : { kind: 'npm', version: input.version },
    );
    if (plan.status === 'already_pinned') return { status: 'already_pinned' };
    if (plan.status !== 'planned') return blocked(plan.reason);

    const body = proposalBody(input, plan.previous, plan.target);
    const existing = await forge.branchTip(repository, branch);
    if (existing === null) {
      if ((await forge.branchTip(repository, base)) !== baseSha)
        return { status: 'retry', reason: 'deployment_base_moved' };
      const change: FileWrite = {
        message: title,
        branch: base,
        newBranch: branch,
        content: Buffer.from(plan.file, 'utf8').toString('base64'),
        sha: original.sha,
      };
      try {
        await forge.writeFile(repository, deployment.file, change);
      } catch {
        // The answer may have been lost after the branch was made. It is read back below; the write is never sent again here.
      }
      const made = await forge.branchTip(repository, branch);
      if (made === null) return blocked('deployment_branch_unconfirmed');
      if (!(await branchMatches(forge, repository, baseSha, made, deployment.file, plan.file)))
        return blocked('deployment_branch_conflict');
    } else if (!(await branchMatches(forge, repository, baseSha, existing, deployment.file, plan.file))) {
      return blocked('deployment_branch_conflict');
    }

    const headSha = (await forge.branchTip(repository, branch)) ?? '';
    const pulls = await forge.pullsByHead(repository, branch);
    if (pulls.length > 1) return blocked('deployment_pull_conflict');
    if (pulls.length === 0) {
      try {
        await forge.createPull(repository, { head: branch, base, title, body });
      } catch {
        // Read back below; a lost answer may still have opened the pull request.
      }
      const after = await forge.pullsByHead(repository, branch);
      if (after.length !== 1 || !pullMatches(after[0], { branch, base, title, body, headSha }))
        return blocked('deployment_pull_unconfirmed');
      return { status: 'opened', repository, pullRequest: after[0].number, branch };
    }
    const [pull] = pulls;
    if (pull.state !== 'open') return blocked('deployment_pull_closed');
    if (!pullMatches(pull, { branch, base, title, body, headSha })) return blocked('deployment_pull_conflict');
    return { status: 'already_open', repository, pullRequest: pull.number, branch };
  } catch {
    return { status: 'retry', reason: 'deployment_evidence_unavailable' };
  }
}

// The branch holds exactly one commit on the base that changes the deployment file, and that file is the planned content.
async function branchMatches(
  forge: DeploymentForge,
  repository: string,
  baseSha: string,
  branchSha: string,
  file: string,
  content: string,
): Promise<boolean> {
  if (!fullSha.test(branchSha) || branchSha === baseSha) return false;
  const parents = await forge.commitParents(repository, branchSha);
  if (parents.length !== 1 || parents[0] !== baseSha) return false;
  const changed: Compare = await forge.compare(repository, baseSha, branchSha);
  if (changed.total_commits !== 1 || changed.files?.length !== 1 || changed.files[0].filename !== file) return false;
  const at: FileAt | null = await forge.readFile(repository, file, branchSha);
  return at !== null && Buffer.from(at.content, 'base64').toString('utf8') === content;
}

function pullMatches(
  pull: PullRequest | Record<string, unknown>,
  want: { branch: string; base: string; title: string; body: string; headSha: string },
): boolean {
  const row = pull as {
    title?: unknown;
    body?: unknown;
    head?: { ref?: unknown; sha?: unknown };
    base?: { ref?: unknown };
  };
  return (
    row.title === want.title &&
    row.body === want.body &&
    row.head?.ref === want.branch &&
    row.base?.ref === want.base &&
    (want.headSha === '' || row.head?.sha === want.headSha)
  );
}

// Plain facts only: the release, its commit and changelog entry, the artifact and the pin change. Nothing of the forge's text is copied.
function proposalBody(input: DeploymentProposalInput, previous: string, target: string): string {
  const { artifact, repository } = input;
  const source = input.forgeUrl ? input.forgeUrl.replace(/\/+$/, '') : null;
  const lines = [
    'Release: ' + repository + ' ' + input.tag,
    'Release pull request: ' +
      (source ? source + '/' + repository + '/pulls/' + input.pullRequest : '#' + input.pullRequest),
    'Release commit: ' + input.commitSha,
    'Changelog: ' +
      input.changelogPath +
      ' section ' +
      input.version +
      (source ? ' at ' + source + '/' + repository + '/src/commit/' + input.commitSha + '/' + input.changelogPath : ''),
    artifact.kind === 'container'
      ? 'Verified image: ' + artifact.image + '@' + artifact.digest
      : 'Verified package: ' + artifact.package + '@' + artifact.version + ' (' + artifact.integrity + ')',
    'Pin: ' + previous + ' -> ' + target,
    '',
    'Not merged by ForgeHands: a human reviews and merges it. Rollback: restore the previous pin ' + previous + '.',
  ];
  return lines.join('\n');
}
