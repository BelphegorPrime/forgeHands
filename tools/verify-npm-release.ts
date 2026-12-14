import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseReleaseRepos } from '../src/config.ts';
import { readCappedBody } from '../src/forge/knowledge.ts';
import { parseSemVer } from '../src/release/semver.ts';
import type { ReleaseArtifact } from '../src/types.ts';
import { decodeRecord } from '../src/utils/decoder.ts';

const record = (input: unknown) => {
  const decoded = decodeRecord(input);
  return decoded.ok ? decoded.value : null;
};
const canonicalIntegrity = (value: string) =>
  /^sha512-[A-Za-z0-9+/]{86}==$/.test(value) &&
  Buffer.from(value.slice(7), 'base64').toString('base64') === value.slice(7);

function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

class RegistryResponse extends Error {}
class RetryableRegistryResponse extends RegistryResponse {}

export async function verifyNpmArtifact(
  policy: Extract<ReleaseArtifact, { kind: 'npm' }>,
  version: string,
  expectedIntegrity: string,
  send: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  const name = policy.package;
  need(
    name.length <= 214 &&
      /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) &&
      version.length <= 120 &&
      parseSemVer(version) &&
      canonicalIntegrity(expectedIntegrity),
    'invalid_npm_artifact_identity',
  );
  const base = URL.parse(policy.registry);
  need(
    base?.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash,
    'invalid_npm_registry',
  );
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const get = async (target: URL, accept: string, cap: number) => {
    try {
      const response = await send(target, {
        method: 'GET',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
        headers: { accept },
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 404) {
          if (!response.headers.has('retry-after')) throw new RetryableRegistryResponse('npm_artifact_not_found');
          throw new RegistryResponse('npm_artifact_not_found');
        }
        // Explicit transient responses only. Do not retry redirects, auth failures, or opaque network errors.
        if ([408, 502, 503, 504].includes(response.status) && !response.headers.has('retry-after'))
          throw new RetryableRegistryResponse('npm_registry_unavailable');
        throw new Error('npm_registry_unavailable');
      }
      return await readCappedBody(response, cap);
    } catch (error) {
      if (error instanceof RegistryResponse) throw error;
      throw new Error('npm_registry_unavailable');
    }
  };

  const metadataUrl = new URL(encodeURIComponent(name).replace(/^%40/, '@') + '/' + encodeURIComponent(version), base);
  const bytes = await get(metadataUrl, 'application/json', 256 * 1024);
  need(bytes, 'npm_metadata_too_large');
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('invalid_npm_metadata');
  }
  const metadata = record(document);
  const dist = record(metadata?.dist);
  need(metadata?.name === name && metadata.version === version && dist, 'npm_metadata_identity_mismatch');
  need(dist.integrity === expectedIntegrity, 'npm_integrity_mismatch');
  const tarball = typeof dist.tarball === 'string' && dist.tarball.length <= 2_048 ? URL.parse(dist.tarball) : null;
  need(
    tarball &&
      tarball.origin === base.origin &&
      tarball.pathname.startsWith(base.pathname) &&
      tarball.pathname.endsWith('.tgz') &&
      !/%(?:25|2f|5c)/i.test(tarball.pathname) &&
      !tarball.username &&
      !tarball.password &&
      !tarball.search &&
      !tarball.hash,
    'unsafe_npm_tarball_url',
  );
  const archive = await get(tarball, 'application/octet-stream', 16 * 1024 * 1024);
  need(archive, 'npm_tarball_too_large');
  need(
    archive.length > 0 && 'sha512-' + createHash('sha512').update(archive).digest('base64') === expectedIntegrity,
    'npm_tarball_integrity_mismatch',
  );
  return { status: 'verified', kind: 'npm', package: name, version, integrity: expectedIntegrity } as const;
}

export async function verifyConfiguredNpmRelease(
  [repository, version, integrity, ...extra]: string[],
  config: string | undefined,
  send: typeof fetch = fetch,
  signal?: AbortSignal,
) {
  need(repository && version && integrity && !extra.length, 'invalid_npm_artifact_identity');
  let policy: ReleaseArtifact | undefined;
  try {
    policy = parseReleaseRepos(config).get(repository.toLowerCase())?.artifact;
  } catch {
    throw new Error('invalid_npm_artifact_policy');
  }
  need(policy?.kind === 'npm', 'npm_artifact_not_configured');
  return verifyNpmArtifact(policy, version, integrity, send, signal);
}

const maxWaitMs = 60 * 60 * 1000;

type WaitRuntime = {
  send?: typeof fetch;
  now?: () => number;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
};

/** Opt-in read-only wait. Every attempt rechecks the same explicit version and integrity. */
export async function waitForConfiguredNpmRelease(
  args: string[],
  config: string | undefined,
  timeoutMs = maxWaitMs,
  {
    send = fetch,
    now = () => performance.now(),
    delay = (ms, signal) => sleep(ms, undefined, { signal }),
  }: WaitRuntime = {},
) {
  need(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= maxWaitMs, 'invalid_npm_wait_timeout');
  const target = [...args];
  const repository = target[0]?.toLowerCase();
  const deadline = now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const ensureTime = () => need(!signal.aborted && now() < deadline, 'npm_artifact_wait_timeout');

  for (let attempt = 1; attempt <= 24; attempt++) {
    ensureTime();
    try {
      const result = await verifyConfiguredNpmRelease(target, config, send, signal);
      ensureTime();
      return { ...result, repository, attempts: attempt };
    } catch (error) {
      ensureTime();
      if (!(error instanceof RetryableRegistryResponse)) throw error;
      if (attempt === 24) throw new Error('npm_artifact_wait_attempts_exhausted');
    }
    const wait = Math.min(30_000 * 2 ** (attempt - 1), 300_000);
    need(wait < deadline - now(), 'npm_artifact_wait_timeout');
    try {
      await delay(wait, signal);
    } catch (error) {
      ensureTime();
      throw error;
    }
  }
  throw new Error('npm_artifact_wait_attempts_exhausted');
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const result =
      args[0] === '--wait'
        ? await waitForConfiguredNpmRelease(args.slice(1), process.env.RELEASE_REPOS)
        : await verifyConfiguredNpmRelease(args, process.env.RELEASE_REPOS);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const reason =
      error instanceof Error && /^(?:invalid_|unsafe_)?npm_[a-z_]+$/.test(error.message)
        ? error.message
        : 'npm_verification_unavailable';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
