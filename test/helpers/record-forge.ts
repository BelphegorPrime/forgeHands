import { recordVerifiedPrerelease } from '../../tools/rc-record-release.ts';
import { runnerForge } from '../../src/release/runner-forge.ts';

// The prerelease record is written through the runner's forge, as the tools use it: the API base is split into origin and repository.
export function recordThrough(
  input: { api: URL; token: string; tag: string; commitSha: string; image: string; digest: string },
  send: typeof fetch,
) {
  const { api, token, ...rest } = input;
  return recordVerifiedPrerelease({
    ...rest,
    forge: runnerForge(api.origin, token, send),
    repository: api.pathname.replace(/^\/api\/v1\/repos\//, '').replace(/\/$/, ''),
  });
}
