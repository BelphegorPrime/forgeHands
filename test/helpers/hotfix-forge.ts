import { ForgejoForge, forgejoTransport } from '../../src/forge/forgejo/index.ts';
import { hotfixReads } from '../../src/release/hotfix/forge-reads.ts';

// The hotfix flow reads and writes through the Forgejo client on the test's fake wire, with the configured token (AGENTS.md).
export function forgejoOn(send: typeof fetch, token = 'fixture-only', url = 'https://git.szb.marcel.codes') {
  return new ForgejoForge(
    forgejoTransport({ forgeAccess: { url, token }, timeoutMs: 10_000, dryRun: false, dryRunRepos: new Set() }, send),
  );
}

export function hotfixForgeOn(send: typeof fetch, token = 'fixture-only', url = 'https://git.szb.marcel.codes') {
  return hotfixReads(forgejoOn(send, token, url));
}
