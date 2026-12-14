import { createHash } from 'node:crypto';
import { parseReleaseRepos } from '../src/config.ts';
import { type DeploymentDraftForge, reconcileDeploymentDraft } from '../src/release/deployment-draft.ts';
import { compareSemVer, parseSemVer } from '../src/release/semver.ts';
import { type ConfirmedNpmRelease, readNpmReleaseProof } from './npm-release-evidence.ts';
import { forgejoDeploymentDraft } from './rc-deployment-forgejo.ts';
import { gitDeploymentDraft } from './rc-deployment-git.ts';

export type NpmReleaseSource = { issue: number; changelogLine: number };

interface FileSnapshot {
  commit: string;
  mode: string;
  content: string;
}

const block = (reason: string) => ({ status: 'blocked', reason }) as const;
export function npmDeploymentBranch(source: string, tag: string, repository: string, base: string, file: string) {
  return (
    'deploy/npm/' +
    createHash('sha256')
      .update(JSON.stringify([source, tag, repository, base, file]))
      .digest('hex')
  );
}

const pinTemplate = /^([A-Z][A-Z0-9_]*=)\{version\}$/;

/** Produces a reviewable update for one configured env-file pin, with no write capability. */
export async function planNpmDeployment(
  input: {
    enabled: boolean;
    proofDirectory: string;
    config: string | undefined;
    binding: ConfirmedNpmRelease;
    source?: NpmReleaseSource;
  },
  tag: Parameters<typeof readNpmReleaseProof>[3],
  readSnapshot: (repository: string, file: string) => Promise<FileSnapshot>,
) {
  if (input.enabled !== true) return { status: 'disabled' } as const;

  try {
    const source = input.binding.repository.toLowerCase();
    const settings = parseReleaseRepos(input.config).get(source);
    const deployment = settings?.deployment;
    if (!deployment) return { status: 'not_configured' } as const;
    const repository = deployment.repository.toLowerCase();
    const { file } = deployment;
    const pin = pinTemplate.exec(deployment.pinPattern)?.[1];
    if (
      settings.artifact?.kind !== 'npm' ||
      repository === source ||
      !pin ||
      !/(?:^|\/)(?:\.env(?:\.[a-zA-Z0-9_-]+)?|[a-zA-Z0-9_.-]+\.env)$/.test(file)
    )
      return block('invalid_npm_deployment_policy');

    const proof = await readNpmReleaseProof(input.proofDirectory, input.config, input.binding, tag);
    if (!proof) return block('npm_release_proof_missing');
    const snapshot = await readSnapshot(repository, file);
    if (
      !/^[a-f0-9]{40}$/.test(snapshot.commit) ||
      !/[1-9a-f]/.test(snapshot.commit) ||
      snapshot.mode !== '100644' ||
      Buffer.byteLength(snapshot.content) > 512 * 1024 ||
      /\0|\r(?!\n)/.test(snapshot.content)
    )
      return block('invalid_npm_deployment_snapshot');

    const lines = snapshot.content.split('\n');
    // Reject multiline and interpolated env formats rather than guessing their meaning.
    if (!lines.every((line) => /^(?:[ \t]*(?:#.*)?|[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_./:@+,-]*)\r?$/.test(line)))
      return block('unsupported_npm_deployment_file');
    const matches = lines.flatMap((line, index) => (line.startsWith(pin) ? [index] : []));
    if (matches.length !== 1) return block('npm_deployment_pin_missing_or_ambiguous');

    const index = matches[0];
    const line = lines[index];
    const ending = line.endsWith('\r') ? '\r' : '';
    const previous = line.slice(pin.length, line.length - ending.length);
    const oldVersion = parseSemVer(previous);
    const newVersion = parseSemVer(proof.version);
    if (!oldVersion || !newVersion) return block('invalid_npm_deployment_pin');
    const order = compareSemVer(oldVersion, newVersion);
    if (order > 0) return block('npm_deployment_downgrade');
    if (order === 0) return { status: 'already_pinned', version: proof.version } as const;
    const latest = await readNpmReleaseProof(input.proofDirectory, input.config, input.binding, tag);
    if (!latest || latest.commitSha !== proof.commitSha || latest.integrity !== proof.integrity)
      return block('npm_release_proof_changed');

    lines[index] = pin + proof.version + ending;
    return {
      status: 'planned',
      repository,
      file,
      baseCommit: snapshot.commit,
      previous,
      content: lines.join('\n'),
      release: proof,
    } as const;
  } catch {
    return block('npm_deployment_plan_unavailable');
  }
}

/** Draft only. A trusted caller supplies the separate, current deployment approval. */
export async function proposeNpmDeploymentDraft(
  input: Parameters<typeof planNpmDeployment>[0],
  target: { base: string; forge: DeploymentDraftForge },
  tag: Parameters<typeof readNpmReleaseProof>[3],
  approved: (
    binding: ConfirmedNpmRelease,
    target: { repository: string; base: string; file: string },
  ) => Promise<boolean>,
) {
  if (input.enabled !== true) return { status: 'disabled' } as const;
  const { base, forge } = target;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(base) || base.includes('..') || /(?:\.|\.lock)$/.test(base))
    return block('invalid_npm_deployment_base');
  try {
    const policy = parseReleaseRepos(input.config).get(input.binding.repository.toLowerCase())?.deployment;
    if (!policy) return { status: 'not_configured' } as const;
    const repository = policy.repository.toLowerCase();
    const destination = { repository, base, file: policy.file };
    if (forge.repository !== repository) return block('invalid_npm_deployment_destination');
    const beforeWrite = async () =>
      (await approved(input.binding, destination)) &&
      !!(await readNpmReleaseProof(input.proofDirectory, input.config, input.binding, tag));
    if (!(await approved(input.binding, destination))) return block('npm_deployment_not_approved');

    const update = await planNpmDeployment(input, tag, async (repo, path) => {
      if (repo !== repository || path !== destination.file) throw new Error('npm_deployment_destination_changed');
      const commit = await forge.readTip(base);
      return { ...(await forge.readFile(commit, path)), commit };
    });
    if (update.status !== 'planned') return update;
    const { release } = update;
    const source = input.source;
    if (
      source &&
      (!Number.isSafeInteger(source.issue) ||
        source.issue < 1 ||
        !Number.isSafeInteger(source.changelogLine) ||
        source.changelogLine < 1)
    )
      return block('npm_release_source_not_verified');
    const sourceRepo = 'https://git.szb.marcel.codes/' + release.repository;
    return await reconcileDeploymentDraft(
      {
        base,
        source: update.baseCommit,
        path: update.file,
        branch: npmDeploymentBranch(release.repository, release.tag, repository, base, update.file),
        title: 'WIP: Pin ' + release.package + ' to ' + release.version,
        body: [
          'Source: ' + release.repository + ' at ' + release.tag,
          'Release commit: ' + release.commitSha,
          ...(source
            ? [
                'Release issue: ' + sourceRepo + '/issues/' + source.issue,
                'Changelog: ' +
                  sourceRepo +
                  '/src/commit/' +
                  release.commitSha +
                  '/CHANGELOG.md#L' +
                  source.changelogLine,
              ]
            : []),
          'Verified package: ' + release.package + '@' + release.version,
          'SHA-512 SRI: ' + release.integrity,
          '',
          'Review and merge separately. Rollback: restore the previous pin ' + update.previous + '.',
        ].join('\n'),
        content: update.content,
      },
      forge,
      beforeWrite,
    );
  } catch {
    return block('npm_deployment_draft_unavailable');
  }
}

/** Protected callers only: fix the Forgejo adapter to precisely one target before giving it a token. */
export async function proposeForgejoNpmDeployment(
  input: Parameters<typeof planNpmDeployment>[0],
  target: { base: string; token: string },
  tag: Parameters<typeof readNpmReleaseProof>[3],
  approved: Parameters<typeof proposeNpmDeploymentDraft>[3],
) {
  if (input.enabled !== true) return { status: 'disabled' } as const;
  try {
    const source = input.binding.repository.toLowerCase();
    const settings = parseReleaseRepos(input.config).get(source);
    if (!settings?.deployment) return { status: 'not_configured' } as const;
    const { file } = settings.deployment;
    const repository = settings.deployment.repository.toLowerCase();
    const { base, token } = target;
    if (settings.artifact?.kind !== 'npm' || source === repository) return block('invalid_npm_deployment_destination');
    const branch = npmDeploymentBranch(source, input.binding.tag, repository, base, file);
    const git = gitDeploymentDraft({ repository, base, token, npmTarget: { branch, path: file } });
    try {
      const forge = forgejoDeploymentDraft({ repository, token, git, npmTarget: { branch, base } });
      return await proposeNpmDeploymentDraft(input, { forge, base }, tag, approved);
    } finally {
      git.close();
    }
  } catch {
    return block('npm_deployment_adapter_unavailable');
  }
}
