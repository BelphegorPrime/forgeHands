import { parseReleaseRepos } from '../src/config.ts';
import { parseSemVer, renderTag } from '../src/release/semver.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import type { NpmReleaseSource } from './npm-release-deployment.ts';
import type { ConfirmedNpmRelease } from './npm-release-evidence.ts';
import { npmReleaseStatusJournal, runNpmPostPublication } from './npm-release-stage.ts';

import { publishNpmTimeoutTicket } from './npm-timeout-ticket.ts';

const server = 'https://git.szb.marcel.codes';
const project = 'marcel/forgehands';
const denied = (reason: string) => ({ status: 'blocked', reason }) as const;
const isRepo = (value: string) => /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(value);
const isSha = (value: string) => /^[a-f0-9]{40}$/.test(value) && /[a-f1-9]/.test(value);
const isTag = (value: string) =>
  /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value) && !value.includes('..') && !/(?:\.|\.lock)$/.test(value);
const row = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
function parse(raw: string | undefined) {
  if (!raw || Buffer.byteLength(raw) > 4096) return null;
  try {
    return row(JSON.parse(raw));
  } catch {
    return null;
  }
}
function same(row: ReturnType<typeof parse>, binding: ConfirmedNpmRelease) {
  return (
    row?.repository === binding.repository &&
    row?.tag === binding.tag &&
    row?.version === binding.version &&
    row?.commitSha === binding.commitSha &&
    row?.integrity === binding.integrity
  );
}
async function readJson(response: Response) {
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 512 * 1024) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
    return row(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))));
  } finally {
    reader.releaseLock();
  }
}

function exactReleaseSource(text: string, version: string, issue: number): NpmReleaseSource | null {
  const match = '## ' + version;
  const lines = text.split(/\r?\n/);
  const headings = lines.flatMap((line, index) =>
    line === match || line.startsWith(match + ' - ') || line.startsWith(match + ' (') ? [index] : [],
  );
  if (headings.length !== 1) return null;
  const start = headings[0] + 1;
  const end = lines.findIndex((line, index) => index >= start && line.startsWith('## '));
  const markers = lines
    .slice(start, end === -1 ? lines.length : end)
    .filter((line) => /^\s*Release issue:/i.test(line));
  // The marker is a machine-readable line immediately after the heading and any blank lines, not inside a code block.
  const first = lines.slice(start, end === -1 ? lines.length : end).find((line) => line.trim());
  return markers.length === 1 && first === 'Release issue: #' + issue ? { issue, changelogLine: start } : null;
}

/** Manually dispatched, protected Forgejo runner. Release approvals come from operator-managed settings, not dispatch text. */
export async function runForgejoNpmPostPublication(
  env: NodeJS.ProcessEnv,
  { send = fetch, stage = runNpmPostPublication }: { send?: typeof fetch; stage?: typeof runNpmPostPublication } = {},
) {
  if (env.FH_NPM_POST_PUBLISH !== '1') return { status: 'disabled' } as const;
  const { FH_NPM_OPERATOR, FH_NPM_READ_TOKEN, FH_NPM_STATUS_DIR } = env;
  if (
    env.FORGEJO_SERVER_URL !== server ||
    env.FORGEJO_REPOSITORY?.toLowerCase() !== project ||
    env.FH_NPM_REF !== 'refs/heads/master' ||
    env.FH_NPM_EVENT !== 'workflow_dispatch' ||
    !FH_NPM_OPERATOR ||
    FH_NPM_OPERATOR !== env.FH_NPM_ACTOR ||
    !FH_NPM_READ_TOKEN ||
    !/^[\x21-\x7e]+$/.test(FH_NPM_READ_TOKEN) ||
    !FH_NPM_STATUS_DIR
  )
    return denied('npm_workflow_not_enrolled');

  const binding: ConfirmedNpmRelease = {
    repository: env.FH_NPM_REPO ?? '',
    version: env.FH_NPM_VERSION ?? '',
    tag: env.FH_NPM_TAG ?? '',
    commitSha: env.FH_NPM_SHA ?? '',
    integrity: env.FH_NPM_SRI ?? '',
  };
  const enrollment = parse(env.FH_NPM_PUBLICATION_APPROVAL);
  const contexts = enrollment?.checks;
  if (
    !isRepo(binding.repository) ||
    !isSha(binding.commitSha) ||
    !isTag(binding.tag) ||
    binding.version.length > 120 ||
    !parseSemVer(binding.version) ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(binding.integrity) ||
    !same(enrollment, binding) ||
    !Array.isArray(contexts) ||
    contexts.length < 1 ||
    contexts.length > 20 ||
    new Set(contexts).size !== contexts.length ||
    !contexts.every((context) => typeof context === 'string' && /^[\x20-\x7e]{1,120}$/.test(context))
  )
    return denied('npm_publication_approval_mismatch');

  try {
    const config = env.RELEASE_REPOS;
    const policy = parseReleaseRepos(config).get(binding.repository);
    if (policy?.artifact?.kind !== 'npm' || renderTag(policy.tagPattern, binding.version) !== binding.tag)
      return denied('npm_workflow_not_enrolled');
    const root = new URL('/api/v1/repos/' + binding.repository + '/', server);
    const get = (path: string) =>
      send(new URL(path, root), {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { authorization: 'token ' + FH_NPM_READ_TOKEN },
      });
    const publication = async (target: ConfirmedNpmRelease) => {
      if (!same(enrollment, target)) return false;
      const ci = await readJson(await get('commits/' + target.commitSha + '/status'));
      const statuses = ci?.statuses;
      if (
        ci?.sha !== target.commitSha ||
        ci.state !== 'success' ||
        !Array.isArray(statuses) ||
        statuses.length !== ci.total_count
      )
        return false;
      return contexts.every((context) => {
        const matches = statuses.map(row).filter((entry) => entry?.context === context);
        return matches.length === 1 && (matches[0]?.status ?? matches[0]?.state) === 'success';
      });
    };
    const deploymentApproval = parse(env.FH_NPM_DEPLOYMENT_APPROVAL);
    const approvedDestination = row(deploymentApproval?.destination);
    const base = env.FH_NPM_DEPLOYMENT_BASE;
    const token = env.FH_NPM_DEPLOYMENT_TOKEN;
    const issue = enrollment?.sourceIssue;
    const deploymentEnabled = env.FH_NPM_REQUEST_DRAFT === 'true';
    const deployment = policy.deployment;
    if (
      deploymentEnabled &&
      (!deployment ||
        !same(deploymentApproval, binding) ||
        !base ||
        !token ||
        approvedDestination?.repository !== deployment.repository.toLowerCase() ||
        approvedDestination?.base !== base ||
        approvedDestination?.file !== deployment.file)
    )
      return denied('npm_deployment_approval_mismatch');

    const resolveDeploymentSource = async (target: ConfirmedNpmRelease) => {
      if (!same(enrollment, target) || typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1)
        return null;
      try {
        const response = await readJson(await get('contents/CHANGELOG.md?ref=' + target.commitSha));
        if (
          response?.path !== 'CHANGELOG.md' ||
          response.type !== 'file' ||
          response.encoding !== 'base64' ||
          typeof response.content !== 'string' ||
          typeof response.size !== 'number' ||
          response.size < 1 ||
          response.size > 256 * 1024
        )
          return null;
        const encoded = response.content.replace(/\r?\n/g, '');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.length !== response.size || bytes.toString('base64') !== encoded) return null;
        const changelog = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const source = exactReleaseSource(changelog, target.version, issue);
        if (!source) return null;
        const ticket = await readJson(await get('issues/' + issue));
        return ticket?.number === issue &&
          (ticket.state === 'open' || ticket.state === 'closed') &&
          ticket.pull_request == null
          ? source
          : null;
      } catch {
        return null;
      }
    };
    const tag = {
      async observe(repository: string, tag: string) {
        if (repository !== binding.repository || tag !== binding.tag) return { kind: 'unknown' } as const;
        const response = await get('tags/' + encodeURIComponent(tag));
        if (response.status === 404) return { kind: 'absent' } as const;
        const info = await readJson(response);
        const oid = row(info?.commit)?.sha;
        return info?.name === tag && typeof oid === 'string' && isSha(oid)
          ? ({ kind: 'present', commitSha: oid } as const)
          : ({ kind: 'unknown' } as const);
      },
    };
    const result = await stage(
      {
        enabled: true,
        binding,
        config,
        proofDirectory: FH_NPM_STATUS_DIR,
        deployment: deploymentEnabled && base && token ? { base, token } : undefined,
      },
      {
        confirmPublication: publication,
        resolveDeploymentSource,
        confirmDeployment: async (target, destination) =>
          same(deploymentApproval, target) &&
          destination.repository === approvedDestination?.repository &&
          destination.base === approvedDestination?.base &&
          destination.file === approvedDestination?.file,
        tag,
        recordStatus: npmReleaseStatusJournal(FH_NPM_STATUS_DIR),
        verification: { send },
      },
    );
    const timeout =
      'phase' in result &&
      result.phase === 'artifact' &&
      result.status === 'blocked' &&
      result.reason === 'npm_artifact_wait_timeout';
    const draft =
      'phase' in result &&
      result.phase === 'deployment' &&
      (result.status === 'opened' || result.status === 'already_open')
        ? result.pullRequest
        : undefined;
    if (!timeout && draft === undefined) return result;
    // The summary remains available even when dedicated ticket feedback is off or unconfirmed.
    try {
      if (!(await publication(binding))) return result;
      const source = await resolveDeploymentSource(binding);
      if (!source) return result;
      const currentTag = await tag.observe(binding.repository, binding.tag);
      if (currentTag.kind !== 'present' || currentTag.commitSha !== binding.commitSha) return result;
      const issueUrl = new URL('/' + binding.repository + '/issues/' + source.issue, server).href;
      const changelogUrl = new URL(
        '/' + binding.repository + '/src/commit/' + binding.commitSha + '/CHANGELOG.md#L' + source.changelogLine,
        server,
      ).href;
      const draftUrl =
        draft !== undefined && deployment && Number.isSafeInteger(draft) && draft > 0
          ? new URL('/' + deployment.repository + '/pulls/' + draft, server).href
          : undefined;
      if (!timeout && !draftUrl) return result;
      let ticketFeedback: string | undefined;
      if (timeout && env.FH_NPM_TIMEOUT_FEEDBACK === '1') {
        const writer = env.FH_NPM_TIMEOUT_TICKET_TOKEN;
        if (!writer || !/^[\x21-\x7e]+$/.test(writer) || writer === FH_NPM_READ_TOKEN || writer === token) {
          ticketFeedback = 'writer_not_configured';
        } else {
          try {
            ticketFeedback = await publishNpmTimeoutTicket(
              root,
              binding,
              source.issue,
              changelogUrl,
              writer,
              async () => {
                if (!(await publication(binding))) return false;
                const freshSource = await resolveDeploymentSource(binding);
                if (freshSource?.issue !== source.issue || freshSource.changelogLine !== source.changelogLine)
                  return false;
                const freshTag = await tag.observe(binding.repository, binding.tag);
                return freshTag.kind === 'present' && freshTag.commitSha === binding.commitSha;
              },
              send,
            );
          } catch {
            ticketFeedback = 'unconfirmed';
          }
        }
      }
      return {
        ...result,
        handover: {
          issueUrl,
          changelogUrl,
          ...(ticketFeedback ? { ticketFeedback } : {}),
          releaseTag: binding.tag,
          commitSha: binding.commitSha,
          ...(draftUrl ? { draftUrl, action: 'review_deployment_draft' } : { action: 'check_registry_propagation' }),
        },
      };
    } catch {
      return result;
    }
  } catch {
    return denied('npm_workflow_unavailable');
  }
}

if (import.meta.main) {
  const result = await runForgejoNpmPostPublication(process.env);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status === 'blocked') process.exitCode = 1;
}
