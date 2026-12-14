import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { parseReleaseRepos } from '../src/config.ts';
import type { PipelineTags } from '../src/release/commit-tag.ts';
import { parseSemVer, renderTag } from '../src/release/semver.ts';
import { waitForConfiguredNpmRelease } from './verify-npm-release.ts';

const maxBytes = 2048;

export interface ConfirmedNpmRelease {
  repository: string;
  version: string;
  tag: string;
  commitSha: string;
  integrity: string;
}

function expected(config: string | undefined, binding: ConfirmedNpmRelease) {
  const repository = binding.repository.toLowerCase();
  const settings = parseReleaseRepos(config).get(repository);
  const packageName = settings?.artifact?.kind === 'npm' ? settings.artifact.package : undefined;
  if (
    !settings ||
    !packageName ||
    repository.length > 200 ||
    !/^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*)+$/.test(repository) ||
    binding.version.length > 120 ||
    !parseSemVer(binding.version) ||
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(binding.tag) ||
    binding.tag.includes('..') ||
    binding.tag.endsWith('.') ||
    binding.tag.endsWith('.lock') ||
    binding.tag !== renderTag(settings.tagPattern, binding.version) ||
    !/^[a-f0-9]{40}$/.test(binding.commitSha) ||
    !/[1-9a-f]/.test(binding.commitSha) ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(binding.integrity) ||
    Buffer.from(binding.integrity.slice(7), 'base64').toString('base64') !== binding.integrity.slice(7)
  ) {
    throw new Error('invalid_npm_release_binding');
  }
  return {
    kind: 'forgehands-npm-artifact-proof',
    schema: 1,
    repository,
    version: binding.version,
    tag: binding.tag,
    commitSha: binding.commitSha,
    package: packageName,
    integrity: binding.integrity,
  } as const;
}

type Proof = ReturnType<typeof expected>;
type TagReader = Pick<PipelineTags, 'observe'>;

async function verifyTag(proof: Proof, tag: TagReader) {
  const ref = await tag.observe(proof.repository, proof.tag);
  if (ref.kind !== 'present' || ref.commitSha !== proof.commitSha) throw new Error('npm_release_tag_not_confirmed');
}

function proofFile(directory: string, proof: Proof) {
  const name = createHash('sha256')
    .update(JSON.stringify([proof.repository, proof.tag]))
    .digest('hex');
  return join(directory, name + '.json');
}

async function privateDir(directory: string) {
  if (!isAbsolute(directory) || directory === '/') throw new Error('invalid_npm_proof_directory');
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if ((await dir.stat()).mode & 0o077) throw new Error('invalid_npm_proof_directory');
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

async function readFile(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > maxBytes) throw new Error('invalid_npm_proof_file');
    const data = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size || bytesRead > maxBytes) throw new Error('invalid_npm_proof_file');
    return data.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const serialize = (proof: Proof) => Buffer.from(JSON.stringify(proof) + '\n');

/** Local evidence only. The caller must supply a trusted, already approved release binding and its read-only tag adapter. */
export async function verifyAndStoreNpmRelease(
  directory: string,
  config: string | undefined,
  binding: ConfirmedNpmRelease,
  tag: TagReader,
  runtime?: Parameters<typeof waitForConfiguredNpmRelease>[3],
) {
  const proof = expected(config, binding);
  const dir = await privateDir(directory);
  try {
    await verifyTag(proof, tag);
    const result = await waitForConfiguredNpmRelease(
      [proof.repository, proof.version, proof.integrity],
      config,
      undefined,
      runtime,
    );
    if (result.package !== proof.package) throw new Error('npm_package_binding_changed');
    await verifyTag(proof, tag);

    const file = proofFile(directory, proof);
    const bytes = serialize(proof);
    if (bytes.length > maxBytes) throw new Error('invalid_npm_proof_file');
    const temp = join(directory, '.' + randomUUID() + '.tmp');
    try {
      const out = await open(temp, 'wx', 0o600);
      try {
        await out.writeFile(bytes);
        await out.sync();
      } finally {
        await out.close();
      }
      try {
        await link(temp, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!(await readFile(file)).equals(bytes)) throw new Error('npm_artifact_proof_conflict');
      }
      await dir.sync();
      return proof;
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  } finally {
    await dir.close();
  }
}

/** A deployment planner must rebind the record to the same trusted release and current tag before using it. */
export async function readNpmReleaseProof(
  directory: string,
  config: string | undefined,
  binding: ConfirmedNpmRelease,
  tag: TagReader,
) {
  try {
    const proof = expected(config, binding);
    const dir = await privateDir(directory);
    try {
      if (!(await readFile(proofFile(directory, proof))).equals(serialize(proof))) return null;
      await verifyTag(proof, tag);
      return proof;
    } finally {
      await dir.close();
    }
  } catch {
    return null;
  }
}
