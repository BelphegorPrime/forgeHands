import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { type NpmReleaseSource, proposeForgejoNpmDeployment } from './npm-release-deployment.ts';
import { type ConfirmedNpmRelease, readNpmReleaseProof, verifyAndStoreNpmRelease } from './npm-release-evidence.ts';

type Draft = typeof proposeForgejoNpmDeployment;
type VerificationRuntime = Parameters<typeof verifyAndStoreNpmRelease>[4];
type Approved = Parameters<Draft>[3];
type Tag = Parameters<Draft>[2];

type StageStatus =
  | { phase: 'artifact'; status: 'verified' | 'blocked'; reason?: string }
  | { phase: 'deployment'; status: 'disabled' | 'not_configured' | 'already_pinned' }
  | { phase: 'deployment'; status: 'opened' | 'already_open'; pullRequest: number }
  | { phase: 'deployment'; status: 'blocked'; reason: string };

type StatusWriter = (binding: ConfirmedNpmRelease, status: StageStatus) => Promise<void>;

interface StageRuntime {
  /** Reads the protected publication decision and exact successful CI, not a local status file or dispatch input. */
  confirmPublication: (binding: ConfirmedNpmRelease) => Promise<boolean>;
  confirmDeployment: Approved;
  resolveDeploymentSource?: (binding: ConfirmedNpmRelease) => Promise<NpmReleaseSource | null>;
  tag: Tag;
  recordStatus: StatusWriter;
  verification?: VerificationRuntime;
  propose?: Draft;
}

const code = /^[a-z][a-z_]{0,80}$/;
const reason = (error: unknown) =>
  error instanceof Error && /^((invalid|unsafe)_)?npm_[a-z_]{1,60}$/.test(error.message)
    ? error.message
    : 'npm_artifact_verification_unavailable';

/** Workflow integration seam for an already-published release. Never publishes, installs, merges or deploys. */
export async function runNpmPostPublication(
  input: {
    enabled: boolean;
    proofDirectory: string;
    config: string | undefined;
    binding: ConfirmedNpmRelease;
    deployment?: { base: string; token: string };
  },
  runtime: StageRuntime,
) {
  if (input.enabled !== true) return { status: 'disabled' } as const;

  const binding = Object.freeze({ ...input.binding });
  const { config, proofDirectory } = input;
  const { tag, confirmPublication, confirmDeployment, recordStatus, verification } = runtime;
  const report = async (result: StageStatus) => {
    try {
      await recordStatus(binding, result);
      return result;
    } catch {
      return { status: 'blocked', reason: 'npm_status_write_unconfirmed' } as const;
    }
  };

  let publicationApproved = false;
  try {
    publicationApproved = (await confirmPublication(binding)) === true;
  } catch {
    // A failed lookup is not approval.
  }
  if (!publicationApproved)
    return report({ phase: 'artifact', status: 'blocked', reason: 'npm_publication_not_confirmed' });

  try {
    if (!(await readNpmReleaseProof(proofDirectory, config, binding, tag)))
      await verifyAndStoreNpmRelease(proofDirectory, config, binding, tag, verification);
  } catch (error) {
    return report({ phase: 'artifact', status: 'blocked', reason: reason(error) });
  }

  const artifact = await report({ phase: 'artifact', status: 'verified' });
  if (artifact.status !== 'verified' || !input.deployment) return artifact;

  try {
    const source = await runtime.resolveDeploymentSource?.(binding);
    if (runtime.resolveDeploymentSource && !source)
      return report({ phase: 'deployment', status: 'blocked', reason: 'npm_release_source_not_verified' });
    const propose = runtime.propose ?? proposeForgejoNpmDeployment;
    const draft = await propose(
      { enabled: true, config, proofDirectory, binding, ...(source ? { source } : {}) },
      input.deployment,
      tag,
      async (candidate, destination) =>
        (await confirmPublication(candidate)) === true && (await confirmDeployment(candidate, destination)) === true,
    );
    switch (draft.status) {
      case 'opened':
      case 'already_open':
        return report({ phase: 'deployment', status: draft.status, pullRequest: draft.pullRequest });
      case 'blocked':
        return report({
          phase: 'deployment',
          status: 'blocked',
          reason: code.test(draft.reason) ? draft.reason : 'npm_deployment_unavailable',
        });
      default:
        return report({ phase: 'deployment', status: draft.status });
    }
  } catch {
    return report({ phase: 'deployment', status: 'blocked', reason: 'npm_deployment_unavailable' });
  }
}

/** One immutable status event per outcome. The directory must be protected and persisted by the caller. */
export function npmReleaseStatusJournal(directory: string): StatusWriter {
  return async (binding, status) => {
    if (!isAbsolute(directory) || directory === '/') throw new Error('npm_status_directory_invalid');
    const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if ((await dir.stat()).mode & 0o077) throw new Error('npm_status_directory_invalid');
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            binding.repository.toLowerCase(),
            binding.version,
            binding.tag,
            binding.commitSha,
            binding.integrity,
          ]),
        )
        .digest('hex');
      const event = randomUUID();
      const temp = join(directory, '.' + event + '.tmp');
      const record =
        JSON.stringify({
          kind: 'forgehands-npm-release-status',
          schema: 1,
          observedAt: new Date().toISOString(),
          release: key,
          ...status,
        }) + '\n';
      try {
        const handle = await open(temp, 'wx', 0o600);
        try {
          await handle.writeFile(record);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await link(temp, join(directory, key + '.' + event + '.json'));
        await dir.sync();
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    } finally {
      await dir.close();
    }
  };
}
