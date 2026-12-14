import { parseReleaseRepos } from '../src/config.ts';
import { compareSemVer, parseSemVer } from '../src/release/semver.ts';
import { type ConfirmedNpmRelease, readNpmReleaseProof } from './npm-release-evidence.ts';

interface FileSnapshot {
  commit: string;
  mode: string;
  content: string;
}

const block = (reason: string) => ({ status: 'blocked', reason }) as const;
const pinTemplate = /^([A-Z][A-Z0-9_]*=)\{version\}$/;

/** Produces a reviewable update for one configured env-file pin, with no write capability. */
export async function planNpmDeployment(
  input: { enabled: boolean; proofDirectory: string; config: string | undefined; binding: ConfirmedNpmRelease },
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
