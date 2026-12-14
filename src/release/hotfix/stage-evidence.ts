import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { matchTag } from '../semver.ts';
import { type HotfixReleaseRef, planHotfixBase } from './base.ts';
import type { Forge } from '../../types/forge.ts';
import { createForgejoHotfixPublicationReader } from './publication-forgejo.ts';

const exec = promisify(execFile);
const sha = /^(?!0{40}$)[a-f0-9]{40}$/;
const branchName = /^release\/(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const unavailable = () => new Error('hotfix_stage_evidence_unavailable');

export interface HotfixStageEvidence {
  repository: string;
  directory: string;
  refsComplete: true;
  releases: HotfixReleaseRef[];
}

/** Obtain a disposable, read-only snapshot of one repo's stable line, not a checkout named in a ticket. */
export async function withHotfixStageEvidence<T>(
  input: {
    origin: string;
    token: string;
    repository: string;
    base: string;
    /** The release witness reads the published release through the forge (the configured token, AGENTS.md). */
    forge: Required<Pick<Forge, 'releaseByTag'>>;
  },
  use: (evidence: HotfixStageEvidence) => Promise<T>,
  fixture?: { remote: string },
): Promise<T> {
  const { repository, base, token, forge } = input;
  const origin = URL.parse(input.origin);
  const local =
    fixture &&
    isAbsolute(fixture.remote) &&
    origin?.protocol === 'http:' &&
    origin.hostname === '127.0.0.1' &&
    !!origin.port;
  if (
    !origin ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    origin.username ||
    origin.password ||
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository) ||
    !/^[\x21-\x7e]{1,512}$/.test(token) ||
    (fixture ? !local : origin.protocol !== 'https:')
  )
    throw unavailable();

  const named = branchName.exec(base);
  const version = named ? null : /^v\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(base) ? matchTag(base, 'v{version}') : null;
  if (!named && (!version || version.prerelease.length !== 0)) throw unavailable();
  const line = named ? named[1] + '.' + named[2] : version!.major + '.' + version!.minor;
  const branchRef = 'refs/heads/release/' + line;
  const filter = 'refs/tags/v' + line + '.*';
  const remote = fixture?.remote ?? new URL('/' + repository + '.git', origin).href;
  const directory = await mkdtemp(join(tmpdir(), 'fh-hotfix-stage-'));
  const signal = AbortSignal.timeout(35_000);
  const run = async (...args: string[]) => {
    const { stdout } = await exec('git', ['-c', 'http.followRedirects=false', ...args], {
      cwd: directory,
      timeout: 12_000,
      maxBuffer: 128 * 1024,
      signal,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: directory,
        XDG_CONFIG_HOME: directory,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: fixture ? 'file' : 'https',
        ...(fixture
          ? {}
          : {
              GIT_CONFIG_COUNT: '1',
              GIT_CONFIG_KEY_0: 'http.' + remote + '.extraHeader',
              GIT_CONFIG_VALUE_0: 'Authorization: token ' + token,
            }),
      },
    });
    return stdout.trim();
  };

  try {
    const refs = async () => {
      const listing = await run('ls-remote', '--refs', '--', remote, branchRef, filter);
      const values = new Map<string, string>();
      for (const row of listing ? listing.split('\n') : []) {
        const [id, ref, extra] = row.split('\t');
        if (extra || !sha.test(id) || !ref) throw unavailable();
        if (ref !== branchRef) {
          const v = ref.startsWith('refs/tags/') ? matchTag(ref.slice(10), 'v{version}') : null;
          if (!v || v.prerelease.length !== 0 || v.major + '.' + v.minor !== line) continue;
        }
        if (values.has(ref) || values.size >= 129) throw unavailable();
        values.set(ref, id);
      }
      return values;
    };
    const seen = await refs();
    if (!seen.has(branchRef)) throw unavailable(); // never provision a maintenance branch from intake
    await run('init', '--bare', '--quiet');
    const destination = 'refs/remotes/origin/release/' + line;
    const entries = [...seen].filter(([ref]) => ref !== branchRef);
    if (!entries.length) throw unavailable();
    await run(
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      '--depth=256',
      '--filter=tree:0',
      '--',
      remote,
      branchRef + ':' + destination,
      ...entries.map(([ref]) => ref + ':' + ref),
    );
    if ((await run('rev-parse', '--verify', destination)) !== seen.get(branchRef)) throw unavailable();
    const releases: HotfixReleaseRef[] = [];
    for (const [ref, object] of entries) {
      if ((await run('rev-parse', '--verify', ref)) !== object) throw unavailable();
      const commitSha = await run('rev-parse', '--verify', ref + '^{commit}');
      if (!sha.test(commitSha)) throw unavailable();
      releases.push({ tag: ref.slice(10), commitSha, published: true });
    }
    const candidate = planHotfixBase({
      base,
      authorizedHuman: true,
      refsComplete: true,
      releases,
      observedBranch: { kind: 'absent' },
    });
    if (candidate.status !== 'planned') throw unavailable();

    const readPublished = createForgejoHotfixPublicationReader(
      {
        origin: origin.origin,
        repository,
        token,
        ...(fixture ? { testLocalRemote: fixture.remote } : {}),
      },
      forge,
    );
    const verified = new Set([candidate.baseTag, ...(named ? [] : [base])]);
    for (const tag of verified) {
      const witness = await readPublished(repository, tag);
      if (!witness || witness.commitSha !== releases.find((row) => row.tag === tag)?.commitSha) throw unavailable();
    }
    for (const row of releases) row.published = verified.has(row.tag);
    const current = await refs();
    if (current.size !== seen.size || [...current].some(([ref, object]) => seen.get(ref) !== object))
      throw unavailable();
    return await use({ repository, directory, refsComplete: true, releases });
  } catch {
    // execFile errors can contain request details. Keep output generic.
    throw unavailable();
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}
