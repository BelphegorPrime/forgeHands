import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { decodeRecord } from '../../utils/decoder.ts';
import { parseCommentTime } from '../held-intent.ts';

const repositoryName = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const stableTag = /^v(?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})$/;
const commit = (value: string) => /^[a-f0-9]{40}$/.test(value) && /[1-9a-f]/.test(value);
const maxBody = 256 * 1024;
const unavailable = () => new Error('hotfix_publication_evidence_unavailable');

async function smallJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maxBody) throw unavailable();
      chunks.push(part.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))) as unknown;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn('git', ['-c', 'http.followRedirects=false', ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      killSignal: 'SIGKILL',
    });
    let text = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (part: string) => {
      if (text.length > 4096) return;
      text += part;
      if (text.length > 4096) child.kill('SIGKILL');
    });
    child.on('error', () => reject(unavailable()));
    child.on('close', (status) => {
      if (status !== 0 || text.length > 4096) reject(unavailable());
      else resolve(text.trimEnd());
    });
  });
}

/** Independent read-only stable-release witness. Does not publish or edit a Git or Forgejo ref. */
export function createForgejoHotfixPublicationReader(
  binding: { origin: string; repository: string; token: string; testLocalRemote?: string },
  send: typeof fetch = fetch,
) {
  const { repository, token, testLocalRemote } = binding;
  const origin = URL.parse(binding.origin);
  const local = origin?.protocol === 'http:' && origin.hostname === '127.0.0.1' && !!origin.port;
  if (
    !origin ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !repositoryName.test(repository) ||
    !/^[\x21-\x7e]{1,512}$/.test(token) ||
    (testLocalRemote === undefined ? origin.protocol !== 'https:' : !local || !isAbsolute(testLocalRemote))
  )
    throw unavailable();

  const api = new URL('/api/v1/repos/' + repository + '/', origin);
  const remote = testLocalRemote ?? new URL('/' + repository + '.git', origin).href;

  return async (requested: string, tag: string) => {
    if (requested !== repository || !stableTag.test(tag)) throw unavailable();
    let work: string | undefined;
    try {
      const response = await send(new URL('releases/tags/' + tag, api), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { authorization: 'token ' + token, accept: 'application/json' },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 404) return null;
        throw unavailable();
      }
      const raw = decodeRecord(await smallJson(response));
      if (
        !raw.ok ||
        raw.value.tag_name !== tag ||
        raw.value.draft !== false ||
        raw.value.prerelease !== false ||
        typeof raw.value.id !== 'number' ||
        !Number.isSafeInteger(raw.value.id) ||
        raw.value.id <= 0 ||
        (parseCommentTime(raw.value.published_at) ?? 0) <= 0
      )
        return null;

      work = await mkdtemp(join(tmpdir(), 'fh-hotfix-publication-'));
      const env: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        HOME: work,
        XDG_CONFIG_HOME: work,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: testLocalRemote === undefined ? 'https' : 'file',
        ...(testLocalRemote === undefined
          ? {
              GIT_CONFIG_COUNT: '1',
              GIT_CONFIG_KEY_0: 'http.' + remote + '.extraHeader',
              GIT_CONFIG_VALUE_0: 'Authorization: token ' + token,
            }
          : {}),
      };
      const ref = 'refs/tags/' + tag;
      await git(work, env, 'init', '--bare', '--quiet');
      // Fetch only the exact remote ref into a disposable repo. Verify its object is a commit after peeling,
      // and compare the unpeeled object with a fresh remote read before using that commit as evidence.
      await git(
        work,
        env,
        'fetch',
        '--quiet',
        '--depth=1',
        '--filter=tree:0',
        '--no-tags',
        '--no-recurse-submodules',
        '--',
        remote,
        ref + ':' + ref,
      );
      const object = await git(work, env, 'rev-parse', '--verify', ref);
      const commitSha = await git(work, env, 'rev-parse', '--verify', ref + '^{commit}');
      const still = await git(work, env, 'ls-remote', '--exit-code', '--refs', '--', remote, ref);
      if (!commit(object) || !commit(commitSha) || still !== object + '\t' + ref) throw unavailable();
      // A branch-valued target_commitish provides no evidence; a conflicting exact SHA is explicitly rejected.
      if (
        typeof raw.value.target_commitish === 'string' &&
        commit(raw.value.target_commitish) &&
        raw.value.target_commitish !== commitSha
      )
        return null;
      return { repository, tag, commitSha, published: true, draft: false, prerelease: false };
    } catch {
      throw unavailable();
    } finally {
      if (work) await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
