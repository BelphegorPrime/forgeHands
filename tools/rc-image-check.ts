import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { readCappedBody } from '../src/forge/knowledge.ts';
import { matchTag } from '../src/release/semver.ts';
import { decodeRecord } from '../src/utils/decoder.ts';

const registry = 'https://ghcr.io';
const image = 'belphegorprime/forgehands';
const manifestTypes = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];
const targetArchitectures = ['amd64', 'arm64'] as const;
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const record = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function verifyPublishedRcPlatforms(tag: string, commitSha: string, send: typeof fetch = fetch) {
  const parsed = matchTag(tag, 'v{version}');
  need(
    parsed &&
      (parsed.prerelease.length === 0 ||
        (parsed.prerelease.length === 2 &&
          parsed.prerelease[0] === 'rc' &&
          /^[1-9][0-9]*$/.test(parsed.prerelease[1]))) &&
      /^[0-9a-f]{40}$/.test(commitSha) &&
      /[1-9a-f]/.test(commitSha),
    'invalid_image_identity',
  );
  const version = tag.slice(1);
  const read = async (url: URL, headers: Record<string, string>, digest?: string, requireHeader = false) => {
    let response = await send(url, { signal: AbortSignal.timeout(10_000), redirect: 'manual', headers });
    if (response.status === 307 && digest && url.pathname.includes('/blobs/')) {
      const location = response.headers.get('location');
      need(location, 'unsafe_image_redirect');
      const target = new URL(location);
      need(
        target.origin === 'https://pkg-containers.githubusercontent.com' && !target.username && !target.password,
        'unsafe_image_redirect',
      );
      // The signed CDN URL carries its own credentials; the registry bearer never leaves GHCR.
      await response.body?.cancel();
      response = await send(target, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (requireHeader && response.status === 404) throw new Error('image_release_alias_not_found');
      throw new Error('image_registry_unavailable');
    }
    const bytes = await readCappedBody(response, 2 * 1024 * 1024);
    need(bytes, 'image_response_too_large');
    const hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const header = response.headers.get('docker-content-digest');
    need(
      (!digest || digest === hash) && (!header || header === hash) && (!requireHeader || header === hash),
      'image_digest_mismatch',
    );
    const decoded = record(JSON.parse(new TextDecoder().decode(bytes)));
    need(decoded, 'invalid_image_response');
    return { decoded, hash };
  };
  const tokenUrl = new URL('/token', registry);
  tokenUrl.search = new URLSearchParams({ service: 'ghcr.io', scope: 'repository:' + image + ':pull' }).toString();
  const ticket = await read(tokenUrl, {});
  const token = ticket.decoded.token;
  need(typeof token === 'string' && token.length > 0 && token.length <= 8192, 'image_registry_auth_unavailable');
  const headers = { authorization: 'Bearer ' + token, accept: manifestTypes.join(', ') };
  const getManifest = (ref: string, digest?: string) =>
    read(new URL('/v2/' + image + '/manifests/' + ref, registry), headers, digest, !digest);

  const index = await getManifest(parsed.prerelease.length ? version : tag);
  need(Array.isArray(index.decoded.manifests), 'image_is_not_multi_architecture');
  const platforms: { architecture: (typeof targetArchitectures)[number]; configDigest: string }[] = [];
  for (const architecture of targetArchitectures) {
    const matches = index.decoded.manifests.map(record).filter((entry) => {
      const platform = record(entry?.platform);
      return platform?.os === 'linux' && platform.architecture === architecture;
    });
    const descriptor = matches[0]?.digest;
    need(matches.length === 1 && isDigest(descriptor), 'image_architecture_missing_or_ambiguous');
    const manifest = await getManifest(descriptor, descriptor);
    const configDigest = record(manifest.decoded.config)?.digest;
    need(isDigest(configDigest), 'image_config_unverified');
    const config = await read(new URL('/v2/' + image + '/blobs/' + configDigest, registry), headers, configDigest);
    const labels = record(record(config.decoded.config)?.Labels);
    need(
      config.decoded.architecture === architecture &&
        config.decoded.os === 'linux' &&
        labels?.['org.opencontainers.image.revision'] === commitSha &&
        (labels['org.opencontainers.image.version'] === version || labels['org.opencontainers.image.version'] === tag),
      'image_revision_or_version_mismatch',
    );
    platforms.push({ architecture, configDigest });
  }
  return { status: 'verified', image: 'ghcr.io/' + image, version, commitSha, digest: index.hash, platforms } as const;
}

export async function verifyPublishedRcImage(tag: string, commitSha: string, send: typeof fetch = fetch) {
  const { platforms: _, ...image } = await verifyPublishedRcPlatforms(tag, commitSha, send);
  return image;
}

/** Only absence of the version alias is evidence of pending registry propagation. */
export async function waitForPublishedRcImage(
  tag: string,
  commitSha: string,
  verify = verifyPublishedRcImage,
  now = () => performance.now(),
  pause: (ms: number) => Promise<void> = sleep,
) {
  const cutoff = now() + 60 * 60_000;
  for (let delay = 15_000; ; delay = Math.min(delay * 2, 60_000)) {
    try {
      return await verify(tag, commitSha);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'image_release_alias_not_found') throw error;
      const left = cutoff - now();
      if (left <= 0) throw new Error('image_release_alias_timeout');
      await pause(Math.min(delay, left));
    }
  }
}

if (import.meta.main) {
  try {
    const [tag, sha, extra] = process.argv.slice(2);
    need(!extra && tag && sha, 'invalid_image_identity');
    process.stdout.write(JSON.stringify(await verifyPublishedRcImage(tag, sha)) + '\n');
  } catch (error) {
    const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'unverified_image';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
