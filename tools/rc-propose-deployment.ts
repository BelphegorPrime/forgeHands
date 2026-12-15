import { execFileSync } from 'node:child_process';
import { proposeForgejoDeployment } from './rc-deployment-forgejo.ts';
import { rolloutTicket } from './rc-release-ticket-target.ts';

const primary = 'https://git.szb.marcel.codes';
const project = 'marcel/forgehands';
const image = 'ghcr.io/belphegorprime/forgehands';

type Git = (...args: string[]) => string;
const readGit: Git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 2_000_000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
  }).trimEnd();

export async function runDeploymentStep(env: NodeJS.ProcessEnv, submit = proposeForgejoDeployment, git: Git = readGit) {
  if (env.RC_DEPLOYMENT_DRAFT !== '1') return { status: 'disabled' } as const;
  const {
    RC_VERIFIED_RELEASE_RECEIPT: raw,
    RC_DEPLOYMENT_REPOSITORY: repository,
    RC_DEPLOYMENT_BASE: base,
    RC_DEPLOYMENT_FILE: path,
    RC_DEPLOYMENT_PREVIOUS_PIN: previousPin,
    RC_DEPLOYMENT_TOKEN: token,
    RC_PUBLISH_APPROVER: operator,
    RC_WORKFLOW_ACTOR: actor,
  } = env;
  if (
    env.FORGEJO_SERVER_URL !== primary ||
    env.FORGEJO_REPOSITORY?.toLowerCase() !== project ||
    env.RC_WORKFLOW_REF !== 'refs/heads/master' ||
    !operator ||
    operator !== actor ||
    !repository ||
    !base ||
    !path ||
    !previousPin ||
    !token ||
    !raw ||
    raw.length > 4096
  )
    return { status: 'blocked', reason: 'deployment_step_not_enrolled' } as const;

  try {
    const row: unknown = JSON.parse(raw);
    if (!row || typeof row !== 'object' || Array.isArray(row))
      return { status: 'blocked', reason: 'invalid_deployment_release_receipt' } as const;
    const { status, release, tag, commitSha, digest } = row as Record<string, unknown>;
    if (
      (status !== 'recorded' && status !== 'already_recorded') ||
      typeof release !== 'number' ||
      !Number.isSafeInteger(release) ||
      release <= 0 ||
      typeof tag !== 'string' ||
      tag !== env.RC_CONFIRMED_TAG ||
      !/^v\d{1,9}\.\d{1,9}\.\d{1,9}(?:-rc\.[1-9]\d{0,8})?$/.test(tag) ||
      typeof commitSha !== 'string' ||
      commitSha !== env.RC_CONFIRMED_MERGE ||
      !/^[a-f0-9]{40}$/.test(commitSha) ||
      !/[a-f1-9]/.test(commitSha) ||
      (row as Record<string, unknown>).image !== image ||
      typeof digest !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(digest)
    )
      return { status: 'blocked', reason: 'invalid_deployment_release_receipt' } as const;
    const version = tag.slice(1);
    const lines = git('show', commitSha + ':CHANGELOG.md').split(/\r?\n/);
    const headings = lines.flatMap((line, index) =>
      line === '## ' + version || line.startsWith('## ' + version + ' (') || line.startsWith('## ' + version + ' - ')
        ? [index + 1]
        : [],
    );
    const isRc = tag.includes('-rc.');
    const ticket = isRc ? rolloutTicket(git, commitSha, tag) : null;
    if (headings.length !== 1 || (isRc && !ticket))
      return { status: 'blocked', reason: 'deployment_release_source_not_verified' } as const;

    return await submit(
      { status, release, tag, commitSha, image, digest, source: { issue: ticket?.issue, changelogLine: headings[0] } },
      {
        enabled: true,
        repository,
        sourceRepository: project,
        sourceUrl: primary + '/marcel/forgeHands',
        base,
        path,
        image,
        previousPin,
      },
      token,
    );
  } catch {
    return { status: 'blocked', reason: 'deployment_step_unavailable' } as const;
  }
}

if (import.meta.main) {
  const result = await runDeploymentStep(process.env);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status === 'blocked') process.exitCode = 1;
}
