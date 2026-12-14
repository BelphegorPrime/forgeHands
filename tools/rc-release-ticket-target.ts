const releasePaths = ['CHANGELOG.md', 'openapi.yaml', 'package-lock.json', 'package.json'];

export function rolloutTicket(git: (...args: string[]) => string, commitSha: string, version: string) {
  const oid = /^[0-9a-f]{40}$/;
  const [commit, base, mergedProposal, ...otherParents] = git('rev-list', '--parents', '-n1', commitSha).split(' ');
  if (commit !== commitSha || !oid.test(base ?? '') || otherParents.length) return null;
  const proposal = mergedProposal ?? commit;
  const [head, source, ...parents] = git('rev-list', '--parents', '-n1', proposal).split(' ');
  if (head !== proposal || !oid.test(source ?? '') || parents.length) return null;

  // Only an immutable proposal commit can supply the ticket hint. Never use editable PR metadata.
  const message = git('show', '-s', '--format=%B', proposal);
  const proof = /^Release intent: issue #([1-9][0-9]{0,8}), comment ([1-9][0-9]{0,15}); source ([0-9a-f]{40})\.$/;
  const lines = message.split('\n');
  const markerLines = lines.filter((line) => line.startsWith('Release intent:'));
  const match = markerLines.length === 1 ? proof.exec(markerLines[0]) : null;
  if (lines[0] !== 'chore: release ' + version || !match || match[3] !== source) return null;
  const changes = (from: string, to: string) =>
    git('diff', '--name-only', '--no-renames', '-z', from, to, '--').split('\0').filter(Boolean).sort().join('\0');
  if (changes(source, proposal) !== releasePaths.join('\0') || changes(base, commit) !== releasePaths.join('\0')) {
    return null;
  }
  if (mergedProposal && git('diff', '--name-only', proposal, commit, '--', ...releasePaths)) return null;
  return { issue: Number(match[1]), commandId: Number(match[2]), proposal };
}
