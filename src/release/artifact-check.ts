import { createHash } from 'node:crypto';
import { readCappedBody } from '../forge/knowledge.ts';
import type { ReleaseArtifact } from '../types.ts';
import { parseSemVer } from './semver.ts';

/**
 * One read of an artifact after its tag. `found` carries what the registry proved (the digest or the integrity); `missing` is the only
 * answer that means "not published yet"; `mismatch` is a registry that answered something else than the tag's own artifact, and blocks
 * the deployment at once; `unavailable` is any other failure, read again on the next look.
 */
export type ArtifactResult =
  | { status: 'found'; kind: 'container'; image: string; tag: string; digest: string }
  | { status: 'found'; kind: 'npm'; package: string; version: string; integrity: string }
  | { status: 'missing' }
  | { status: 'mismatch'; reason: string }
  | { status: 'unavailable'; reason: string };

const manifestTypes = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const maxManifestBytes = 4 * 1024 * 1024;
const maxTokenBytes = 16 * 1024;
const tagName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const imageHost = /^(?:[a-z0-9-]+\.)+[a-z0-9-]{2,}(?::\d{1,5})?$|^localhost(?::\d{1,5})?$/;
const imagePath = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const canonicalIntegrity = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * The tags to try for a container, in order. A configured tag form is a template with `{version}`; without tag_forms the release tag
 * of the tag pattern is tried. A prerelease is also tried with the other spelling of its version: with and without the leading v.
 */
export function containerTagForms(artifact: { tagForms?: string[] }, tagPattern: string, version: string): string[] {
  const prerelease = (parseSemVer(version)?.prerelease.length ?? 0) > 0;
  const forms: string[] = [];
  const add = (tag: string) => {
    if (tagName.test(tag) && !forms.includes(tag)) forms.push(tag);
  };
  for (const form of artifact.tagForms ?? [tagPattern]) {
    const tag = form.split('{version}').join(version);
    add(tag);
    if (prerelease && tag === version) add('v' + version);
    if (prerelease && tag === 'v' + version) add(version);
  }
  return forms;
}

/** Looks for the artifact of one version: a container tag (any configured form) or an npm version with its tarball. */
export async function checkArtifact(
  artifact: ReleaseArtifact,
  tagPattern: string,
  version: string,
  send: typeof fetch = fetch,
): Promise<ArtifactResult> {
  if (artifact.kind === 'npm') return checkNpmArtifact(artifact, version, send);
  const forms = containerTagForms(artifact, tagPattern, version);
  if (forms.length === 0) return { status: 'unavailable', reason: 'invalid_tag_form' };
  let unavailable: string | null = null;
  for (const tag of forms) {
    const result = await checkContainerTag(artifact.image, tag, send);
    if (result.status === 'found')
      return { status: 'found', kind: 'container', image: artifact.image, tag, digest: result.digest };
    if (result.status === 'unavailable') unavailable ??= result.reason;
    if (result.status === 'mismatch') return result;
  }
  return unavailable ? { status: 'unavailable', reason: unavailable } : { status: 'missing' };
}

// The image is "host/path" with a registry host; a name without one is not read (no implicit Docker Hub).
function registryOf(image: string): { host: string; path: string } | null {
  const slash = image.indexOf('/');
  if (slash <= 0) return null;
  const host = image.slice(0, slash);
  const path = image.slice(slash + 1);
  return imageHost.test(host) && imagePath.test(path) ? { host, path } : null;
}

type ManifestRead =
  | { status: 'found'; digest: string }
  | { status: 'missing' }
  | { status: 'mismatch'; reason: string }
  | { status: 'unavailable'; reason: string };

// Anonymous pull. A registry that asks for a bearer token (ghcr.io does, for public images too) gets one token request for the
// scope it names; credentials are never sent. The digest comes from the manifest bytes and must equal the registry's own header.
async function checkContainerTag(image: string, tag: string, send: typeof fetch): Promise<ManifestRead> {
  const registry = registryOf(image);
  if (!registry) return { status: 'unavailable', reason: 'invalid_image' };
  const url = new URL('https://' + registry.host + '/v2/' + registry.path + '/manifests/' + tag);
  const plain = { accept: manifestTypes };
  try {
    let response = await get(send, url, plain);
    if (response.status === 401) {
      const challenge = bearerChallenge(response.headers.get('www-authenticate'));
      await response.body?.cancel().catch(() => undefined);
      if (!challenge) return { status: 'unavailable', reason: 'registry_auth_unavailable' };
      const token = await tokenFor(send, challenge);
      if (!token) return { status: 'unavailable', reason: 'registry_auth_unavailable' };
      response = await get(send, url, { ...plain, authorization: 'Bearer ' + token });
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'missing' };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'unavailable', reason: 'registry_unavailable' };
    }
    const bytes = await readCappedBody(response, maxManifestBytes);
    if (!bytes) return { status: 'unavailable', reason: 'manifest_too_large' };
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const header = response.headers.get('docker-content-digest');
    if (header !== digest) return { status: 'mismatch', reason: 'digest_mismatch' };
    return { status: 'found', digest };
  } catch {
    return { status: 'unavailable', reason: 'registry_unavailable' };
  }
}

async function get(send: typeof fetch, url: URL, headers: Record<string, string>): Promise<Response> {
  return send(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000), headers });
}

function bearerChallenge(header: string | null): { realm: string; service?: string; scope?: string } | null {
  if (!header || !/^bearer\s/i.test(header)) return null;
  const params = Object.fromEntries([...header.matchAll(/(\w+)="([^"]*)"/g)].map((match) => [match[1], match[2]]));
  const realm = params.realm;
  if (!realm) return null;
  return { realm, service: params.service, scope: params.scope };
}

async function tokenFor(
  send: typeof fetch,
  challenge: { realm: string; service?: string; scope?: string },
): Promise<string | null> {
  const realm = URL.parse(challenge.realm);
  if (!realm || realm.protocol !== 'https:' || realm.username || realm.password || realm.hash) return null;
  if (challenge.service) realm.searchParams.set('service', challenge.service);
  if (challenge.scope) realm.searchParams.set('scope', challenge.scope);
  const response = await get(send, realm, { accept: 'application/json' });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readCappedBody(response, maxTokenBytes);
  if (!bytes) return null;
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { token?: unknown; access_token?: unknown };
    const token = typeof body.token === 'string' ? body.token : body.access_token;
    return typeof token === 'string' && /^[\x21-\x7e]{1,8192}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

// The registry's metadata names the integrity; the tarball it points to must hash to it. Only then is the package found. The tarball
// link must stay on the registry's origin and below its path, so a metadata answer cannot send the read elsewhere.
async function checkNpmArtifact(
  artifact: Extract<ReleaseArtifact, { kind: 'npm' }>,
  version: string,
  send: typeof fetch,
): Promise<ArtifactResult> {
  const base = URL.parse(artifact.registry);
  if (!base || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash)
    return { status: 'unavailable', reason: 'invalid_npm_registry' };
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const metadataUrl = new URL(
    encodeURIComponent(artifact.package).replace(/^%40/, '@') + '/' + encodeURIComponent(version),
    base,
  );
  const metadata = await npmRead(send, metadataUrl, 'application/json', 256 * 1024);
  if (metadata.status !== 'ok') return metadata;
  let document: { name?: unknown; version?: unknown; dist?: { integrity?: unknown; tarball?: unknown } };
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadata.bytes));
  } catch {
    return { status: 'mismatch', reason: 'invalid_npm_metadata' };
  }
  const integrity = document.dist?.integrity;
  const tarball = typeof document.dist?.tarball === 'string' ? URL.parse(document.dist.tarball) : null;
  if (
    document.name !== artifact.package ||
    document.version !== version ||
    typeof integrity !== 'string' ||
    !canonicalIntegrity.test(integrity)
  )
    return { status: 'mismatch', reason: 'npm_metadata_mismatch' };
  if (
    !tarball ||
    tarball.origin !== base.origin ||
    !tarball.pathname.startsWith(base.pathname) ||
    !tarball.pathname.endsWith('.tgz') ||
    /%(?:25|2f|5c)/i.test(tarball.pathname) ||
    tarball.username ||
    tarball.password ||
    tarball.search ||
    tarball.hash
  )
    return { status: 'mismatch', reason: 'unsafe_npm_tarball_url' };
  const archive = await npmRead(send, tarball, 'application/octet-stream', 16 * 1024 * 1024);
  if (archive.status !== 'ok')
    return archive.status === 'missing' ? { status: 'unavailable', reason: 'npm_tarball_missing' } : archive;
  if ('sha512-' + createHash('sha512').update(archive.bytes).digest('base64') !== integrity)
    return { status: 'mismatch', reason: 'npm_tarball_integrity_mismatch' };
  return { status: 'found', kind: 'npm', package: artifact.package, version, integrity };
}

type NpmRead = { status: 'ok'; bytes: Uint8Array } | { status: 'missing' } | { status: 'unavailable'; reason: string };

// A 404 without Retry-After is "not published"; a 404 with it is a registry asking to come back later, so it is not evidence either way.
async function npmRead(send: typeof fetch, url: URL, accept: string, cap: number): Promise<NpmRead> {
  let response: Response;
  try {
    response = await get(send, url, { accept });
  } catch {
    return { status: 'unavailable', reason: 'npm_registry_unavailable' };
  }
  if (response.status === 404 && !response.headers.has('retry-after')) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'missing' };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'unavailable', reason: 'npm_registry_unavailable' };
  }
  const bytes = await readCappedBody(response, cap);
  return bytes ? { status: 'ok', bytes } : { status: 'unavailable', reason: 'npm_body_too_large' };
}
