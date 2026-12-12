import { execFileSync } from 'node:child_process';
import type { PipelineTags } from '../src/release/commit-tag.ts';

const validTag = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const validCommit = /^[0-9a-f]{40}$/;

/** Use a runner-configured origin, never an address from a candidate, approval, or forge payload. */
export function pipelineGitTags(cwd: string, repository: string): PipelineTags {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 64 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const ref = (requestedRepo: string, tag: string) => {
    if (
      requestedRepo !== repository ||
      !validTag.test(tag) ||
      tag.includes('..') ||
      tag.endsWith('.') ||
      tag.endsWith('.lock')
    )
      throw new Error('invalid_tag_reference');
    return 'refs/tags/' + tag;
  };
  return {
    observe: async (requestedRepo, tag) => {
      const exactRef = ref(requestedRepo, tag);
      const peeledRef = exactRef + '^{}';
      const output = git('ls-remote', '--tags', 'origin', exactRef, peeledRef);
      if (output === '') return { kind: 'absent' };
      const refs = new Map<string, string>();
      if (!output.endsWith('\n')) return { kind: 'unknown' };
      for (const line of output.slice(0, -1).split('\n')) {
        const [sha, name, extra] = line.split('\t');
        if (
          extra !== undefined ||
          !validCommit.test(sha) ||
          !/[1-9a-f]/.test(sha) ||
          (name !== exactRef && name !== peeledRef) ||
          refs.has(name)
        )
          return { kind: 'unknown' };
        refs.set(name, sha);
      }
      const target = refs.has(exactRef) && (refs.get(peeledRef) ?? refs.get(exactRef));
      return target ? { kind: 'present', commitSha: target } : { kind: 'unknown' };
    },
    create: async (requestedRepo, tag, sha) => {
      const name = ref(requestedRepo, tag);
      if (!validCommit.test(sha) || !/[1-9a-f]/.test(sha)) throw new Error('invalid_tag_commit');
      if (git('rev-parse', '--verify', sha + '^{commit}').trim() !== sha) throw new Error('unverified_tag_commit');
      // Deliberately neither force nor delete; specify the exact SHA, not HEAD.
      git('push', '--porcelain', 'origin', sha + ':' + name);
    },
  };
}
