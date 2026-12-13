import { execFileSync } from 'node:child_process';
import { lstatSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatSemVer, latestVersion, parseSemVer } from '../src/release/semver.ts';
import { decodeRecord } from '../src/utils/decoder.ts';

const productionPrimary = 'https://git.szb.marcel.codes';
const productionRepository = 'marcel/forgehands';
const baseBranch = 'master';
const files = ['CHANGELOG.md', 'openapi.yaml', 'package-lock.json', 'package.json'];
const sha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const record = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function openProposal(
  [issue, comment, actor, date, ...extra]: string[],
  context: { primary: string; repository: string; origin?: string },
  send: typeof fetch = fetch,
) {
  const { primary, repository } = context;
  const { RC_PROPOSAL_TOKEN, FORGEJO_REPOSITORY, FORGEJO_SERVER_URL } = process.env;
  need(
    !extra.length &&
      /^\d{1,9}$/.test(issue ?? '') &&
      Number(issue) > 0 &&
      /^\d{1,16}$/.test(comment ?? '') &&
      Number.isSafeInteger(Number(comment)) &&
      Number(comment) > 0 &&
      /^[a-z0-9_][a-z0-9_.-]{0,62}$/i.test(actor ?? '') &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(date ?? '') &&
      Date.parse(date) <= Date.now() &&
      Date.now() - Date.parse(date) <= 15 * 60_000,
    'invalid_or_stale_proposal_request',
  );
  need(
    RC_PROPOSAL_TOKEN && FORGEJO_SERVER_URL === primary && FORGEJO_REPOSITORY?.toLowerCase() === repository,
    'proposal_not_enrolled',
  );
  const api = new URL('/api/v1/repos/' + FORGEJO_REPOSITORY + '/', primary);
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      encoding: 'utf8',
      env: gitEnv,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  need(
    git('remote', 'get-url', 'origin') === (context.origin ?? primary + '/' + FORGEJO_REPOSITORY + '.git'),
    'unexpected_git_origin',
  );
  const forge = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await send(new URL(path, api), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'token ' + RC_PROPOSAL_TOKEN, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    need(response.ok, 'proposal_api_unconfirmed');
    return await response.json();
  };
  const source = git('rev-parse', '--verify', 'HEAD');
  const readRef = (ref: string) => {
    const rows = git('ls-remote', 'origin', ref).split('\n').filter(Boolean);
    if (!rows.length) return null;
    const [oid, name, extra] = rows[0].split('\t');
    need(rows.length === 1 && sha(oid) && name === ref && extra === undefined, 'ambiguous_remote_ref');
    return oid;
  };
  need(sha(source) && git('status', '--porcelain') === '', 'proposal_worktree_not_clean');
  need(readRef('refs/heads/' + baseBranch) === source, 'proposal_source_changed');
  const previous = latestVersion(git('tag', '--list').split('\n'), 'v{version}');
  need(previous, 'no_verified_release_baseline');
  const priorTag = 'v' + formatSemVer(previous);
  const priorSha = git('rev-parse', '--verify', 'refs/tags/' + priorTag + '^{commit}');
  const planOutput = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./rc-proposal-files.ts', import.meta.url)), source, priorSha, priorTag],
    { encoding: 'utf8', env: gitEnv, timeout: 20_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const plan = record(JSON.parse(planOutput));
  const content = record(plan?.files);
  const version = plan?.version;
  const branch = plan?.branch;
  need(
    plan?.status === 'planned' &&
      plan.source === source &&
      typeof version === 'string' &&
      parseSemVer(version)?.prerelease[0] === 'rc' &&
      branch === 'release/rc/' + version &&
      content &&
      JSON.stringify(Object.keys(content).sort()) === JSON.stringify(files),
    'invalid_release_plan',
  );

  const sourceRef = 'refs/heads/' + branch;
  const proof = 'Release intent: issue #' + issue + ', comment ' + comment + '; source ' + source + '.';
  const open = await forge('pulls?state=open&limit=100');
  need(Array.isArray(open) && open.length < 50, 'incomplete_open_pull_list');
  const releasePulls = open.map(record).filter((pull) => {
    const name = record(pull?.head)?.ref;
    return typeof name === 'string' && name.startsWith('release/rc/');
  });
  if (releasePulls.length) {
    const [pr] = releasePulls;
    const head = record(pr?.head);
    const base = record(pr?.base);
    need(
      releasePulls.length === 1 &&
        head?.ref === branch &&
        base?.ref === baseBranch &&
        typeof head.sha === 'string' &&
        head.sha === readRef(sourceRef) &&
        typeof pr?.body === 'string' &&
        pr.body.includes(proof) &&
        typeof pr.number === 'number' &&
        Number.isSafeInteger(pr.number) &&
        pr.number > 0,
      'release_proposal_already_open',
    );
    return { status: 'already_open', pullRequest: pr.number, branch };
  }

  for (const path of files) {
    const next = content[path];
    need(typeof next === 'string' && next.length <= 2_500_000 && lstatSync(path).isFile(), 'invalid_release_file');
    need(git('ls-tree', source, '--', path).startsWith('100644 blob '), 'invalid_release_file_mode');
    writeFileSync(path, next);
  }
  git('add', '--', ...files);
  need(
    JSON.stringify(git('diff', '--cached', '--name-only').split('\n').sort()) === JSON.stringify(files),
    'invalid_release_change_set',
  );
  git(
    '-c',
    'user.name=ForgeHands Release Proposal',
    '-c',
    'user.email=forgehands-release@example.invalid',
    'commit',
    '-m',
    'chore: release v' + version,
    '-m',
    proof,
    '--',
    ...files,
  );
  const candidate = git('rev-parse', '--verify', 'HEAD');
  need(sha(candidate) && readRef('refs/heads/' + baseBranch) === source, 'proposal_source_changed');
  const existing = readRef(sourceRef);
  if (!existing) {
    // An empty expected value can create only; it cannot force an update to an extant branch.
    git('push', '--porcelain', '--force-with-lease=' + sourceRef + ':', 'origin', candidate + ':' + sourceRef);
  } else {
    need(existing === candidate, 'release_proposal_branch_conflict');
  }
  need(readRef(sourceRef) === candidate, 'release_proposal_branch_unverified');
  const pr = record(
    await forge('pulls', {
      title: 'WIP: chore: release v' + version,
      head: branch,
      base: baseBranch,
      body: [
        proof,
        '',
        '## Release review checklist',
        '',
        'Exact proposal head: `' + candidate + '`.',
        '[Release commit range](' + primary + '/' + FORGEJO_REPOSITORY + '/compare/' + priorSha + '...' + source + ').',
        '',
        '- [ ] Reconcile the changelog with the commit range: every release-worthy change is covered, deliberate omissions make sense, and every entry is supported by a commit.',
        '- [ ] Mark breaking changes and link to upgrade guidance for any removed or renamed settings, files, labels or endpoints. If guidance is missing, do not merge yet.',
        '- [ ] Check that `package.json`, `package-lock.json` (including its root package) and `openapi.yaml` all report `' +
          version +
          '`, and the diff changes only those files and `CHANGELOG.md`.',
        '- [ ] Verify CI on this proposal head and merge as the human operator. If the head changes, review the new head.',
        '',
        'This checklist is not approval. Tagging still requires green CI on the exact merge commit and separate operator approval.',
      ].join('\n'),
    }),
  );
  need(
    typeof pr?.number === 'number' &&
      Number.isSafeInteger(pr.number) &&
      pr.number > 0 &&
      record(pr.head)?.sha === candidate &&
      record(pr.base)?.ref === baseBranch,
    'release_proposal_pr_unverified',
  );
  return { status: 'opened', pullRequest: pr.number, branch, candidate };
}

if (import.meta.main) {
  try {
    const outcome = await openProposal(process.argv.slice(2), {
      primary: productionPrimary,
      repository: productionRepository,
    });
    process.stdout.write(JSON.stringify(outcome) + '\n');
  } catch (error) {
    const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'proposal_unconfirmed';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
