import { decodeConfigLogin, decodeJsonConfigObject, decodePlainConfigObject } from '../../config-decoders.ts';
import { parseCommentTime } from '../../release/held-intent.ts';
import { validNpmStatusDirectory } from '../../release/npm-status.ts';
import { parseReleaseArtifact, parseReleaseDeployment, parseReleaseFile } from '../../release-config.ts';
import type { ReleaseFieldContext, ReleaseRepoSettings } from '../../types.ts';
import { decodeRecord } from '../../utils/decoder.ts';
import { parseLoginList } from './identity.ts';
import { REPO, UUID } from './primitives.ts';

function releaseError(repository: string, field: string | null, text: string): never {
  throw new Error('RELEASE_REPOS[' + repository + ']' + (field === null ? '' : '.' + field) + ': ' + text);
}

function releaseField(repository: string, field: string): ReleaseFieldContext {
  return { source: 'RELEASE_REPOS', repository, field };
}

// RELEASE_REPOS: {"owner/repo": {"tag_pattern": "v{version}", "version_files": ["package.json"], "changelog_path": "CHANGELOG.md",
// "prerelease_identifier": "rc", "upgrade_notes_path": "...", "artifact_check": {...}, "deployment": {...}, "gitops": {...}}}. Opt-in only: a repository
// without an entry gets no release settings, and loading them starts no route. Every error names the repository and field, never the value.
export function parseReleaseRepos(raw: string | undefined): Map<string, ReleaseRepoSettings> {
  const repos = new Map<string, ReleaseRepoSettings>();
  if (!raw || !raw.trim()) return repos;
  const decoded = decodeJsonConfigObject(raw);
  if (!decoded.ok)
    throw new Error('RELEASE_REPOS must be a JSON object keyed by repository such as {"owner/repo": {}}');
  for (const [rawKey, value] of Object.entries(decoded.value)) {
    const key = rawKey.trim().toLowerCase();
    if (!REPO.test(key))
      throw new Error(
        'RELEASE_REPOS: invalid repository key; use a full name such as owner/name (GitLab: group/sub/name)',
      );
    const decodedEntry = decodeRecord(value);
    if (!decodedEntry.ok) releaseError(key, null, 'must be an object');
    const entry = decodedEntry.value;

    const rawTag = entry.tag_pattern === undefined ? 'v{version}' : entry.tag_pattern;
    if (typeof rawTag !== 'string' || (rawTag.match(/\{version\}/g) || []).length !== 1) {
      releaseError(key, 'tag_pattern', 'must be a string with exactly one literal {version}');
    }
    const tagPattern = rawTag;

    const rawVersionFiles =
      entry.version_files === undefined ? ['package.json', 'package-lock.json'] : entry.version_files;
    if (!Array.isArray(rawVersionFiles))
      releaseError(key, 'version_files', 'must be an array of safe relative file paths');
    const versionFiles = rawVersionFiles.map((file) => parseReleaseFile(file, releaseField(key, 'version_files')));

    const changelogPath = parseReleaseFile(
      entry.changelog_path === undefined ? 'CHANGELOG.md' : entry.changelog_path,
      releaseField(key, 'changelog_path'),
    );

    const prereleaseIdentifier = entry.prerelease_identifier === undefined ? 'rc' : entry.prerelease_identifier;
    if (
      typeof prereleaseIdentifier !== 'string' ||
      !/^[0-9A-Za-z-]+$/.test(prereleaseIdentifier) ||
      (/^[0-9]+$/.test(prereleaseIdentifier) && /^0[0-9]+$/.test(prereleaseIdentifier))
    ) {
      releaseError(
        key,
        'prerelease_identifier',
        'must be one SemVer prerelease identifier of ASCII letters, digits and hyphens, with no leading zero in a numeric identifier',
      );
    }

    const upgradeNotesPath =
      entry.upgrade_notes_path === undefined
        ? undefined
        : parseReleaseFile(entry.upgrade_notes_path, releaseField(key, 'upgrade_notes_path'));
    const artifact = parseReleaseArtifact(entry.artifact_check, releaseField(key, 'artifact_check'));
    const deployment = parseReleaseDeployment(entry.deployment, releaseField(key, 'deployment'), (repository) =>
      REPO.test(repository.toLowerCase()),
    );
    // A pin changes only after the artifact is proven, and the template must name the artifact's own line, so nothing else of a file moves.
    if (deployment !== undefined) {
      if (artifact === undefined)
        releaseError(key, 'deployment', 'needs artifact_check: the pin changes only after the artifact is found');
      if (deployment.repository.toLowerCase() === key)
        releaseError(key, 'deployment.repository', 'must differ from the repository');
      const pinOk =
        artifact.kind === 'container'
          ? deployment.pinPattern === 'image: ' + artifact.image + ':{version}'
          : /^[A-Z][A-Z0-9_]*=\{version\}$/.test(deployment.pinPattern);
      if (!pinOk)
        releaseError(
          key,
          'deployment.pin_pattern',
          artifact.kind === 'container'
            ? 'must be "image: <artifact_check image>:{version}" with one {version}'
            : 'must be NAME={version}, one environment variable line with one {version}',
        );
    }

    const requiredChecks = parseRequiredChecks(entry.required_checks, key);
    const gitops = parseReleaseGitops(entry.gitops, key);
    if (gitops !== undefined && (deployment === undefined || artifact === undefined))
      releaseError(key, 'gitops', 'needs deployment and artifact_check');

    const settings: ReleaseRepoSettings = { tagPattern, versionFiles, changelogPath, prereleaseIdentifier };
    if (requiredChecks !== undefined) settings.requiredChecks = requiredChecks;
    if (upgradeNotesPath !== undefined) settings.upgradeNotesPath = upgradeNotesPath;
    if (artifact !== undefined) settings.artifact = artifact;
    if (deployment !== undefined) settings.deployment = deployment;
    if (gitops !== undefined) settings.gitops = gitops;
    repos.set(key, settings);
  }
  return repos;
}

// gitops is opt-in outcome observation: exactly one status_publisher login, no wildcard, list or credential field.
function parseReleaseGitops(value: unknown, key: string): { statusPublisher: string } | undefined {
  if (value === undefined) return undefined;
  const decoded = decodePlainConfigObject(value);
  if (!decoded.ok) releaseError(key, 'gitops', 'must be an object with only status_publisher');
  const record = decoded.value;
  for (const field of Object.keys(record))
    if (field !== 'status_publisher') releaseError(key, 'gitops', 'unknown key; only status_publisher is allowed');
  const raw = record.status_publisher;
  const login = typeof raw === 'string' ? decodeConfigLogin(raw) : null;
  if (login === null || !login.ok)
    releaseError(key, 'gitops.status_publisher', 'must be one nonempty Forge account login, not a wildcard or list');
  return { statusPublisher: login.value.toLowerCase() };
}

// required_checks: commit-status contexts that must be green at the merge commit. Absent refuses a ticket release; [] is an explicit "no gate".
function parseRequiredChecks(value: unknown, key: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length > 32 ||
    !value.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 255) ||
    new Set(value).size !== value.length
  )
    releaseError(key, 'required_checks', 'must be an array of distinct, non-empty status context names (at most 32)');
  return value as string[];
}

// RELEASE_TICKET_LABEL and HOTFIX_TICKET_LABEL name the labels of a release or hotfix ticket. They are operator settings, never repository text.
function parseTicketLabel(value: string | undefined, fallback: string, name: string): string {
  const label = value === undefined || value === '' ? fallback : value;
  if (label.length > 50 || !/^[\w][\w ./:-]*$/.test(label) || label.trim() !== label)
    throw new Error(name + ' must be 1 to 50 characters: letters, digits, spaces, and . / : - _ ');
  return label;
}

export function parseReleaseIntake(
  env: NodeJS.ProcessEnv,
  context: {
    humanLogin: string | null;
    forge: string;
    allowedRepos: Set<string>;
    forgeUrl: string | undefined;
    forgeToken: string | undefined;
  },
) {
  const { humanLogin, forge, allowedRepos, forgeUrl, forgeToken } = context;
  const releaseAllowedSenders = new Set<string>(parseLoginList(env.RELEASE_ALLOWED_SENDERS, 'RELEASE_ALLOWED_SENDERS'));
  if (humanLogin) releaseAllowedSenders.add(humanLogin.toLowerCase());
  const releaseCommandRecordValue = env.FORGEJO_RELEASE_COMMAND_RECORD || '0';
  if (releaseCommandRecordValue !== '0' && releaseCommandRecordValue !== '1')
    throw new Error('FORGEJO_RELEASE_COMMAND_RECORD must be 1 or 0');
  const releaseCommandRecord = releaseCommandRecordValue === '1';
  const releaseRepos = parseReleaseRepos(env.RELEASE_REPOS);
  const ticketsValue = env.RELEASE_TICKETS || '0';
  if (ticketsValue !== '0' && ticketsValue !== '1') throw new Error('RELEASE_TICKETS must be 1 or 0');
  const releaseTickets =
    ticketsValue === '1'
      ? {
          releaseLabel: parseTicketLabel(env.RELEASE_TICKET_LABEL, 'release', 'RELEASE_TICKET_LABEL'),
          hotfixLabel: parseTicketLabel(env.HOTFIX_TICKET_LABEL, 'hotfix', 'HOTFIX_TICKET_LABEL'),
        }
      : null;
  if (releaseTickets) {
    // The deployment proposal writes to the deployment repository, so it must be one ForgeHands acts on, like the release repository.
    for (const [key, settings] of releaseRepos)
      if (settings.deployment && !allowedRepos.has(settings.deployment.repository.toLowerCase()))
        throw new Error(
          'RELEASE_REPOS[' + key + '].deployment.repository: must also be in ALLOWED_REPOS (RELEASE_TICKETS=1)',
        );
    if (forge !== 'forgejo') throw new Error('RELEASE_TICKETS needs Forgejo');
    if (!releaseAllowedSenders.size || ![...releaseRepos.keys()].some((repo) => allowedRepos.has(repo.toLowerCase())))
      throw new Error('RELEASE_TICKETS needs an authorized sender and a repository in RELEASE_REPOS and ALLOWED_REPOS');
    if (releaseTickets.releaseLabel === releaseTickets.hotfixLabel)
      throw new Error('RELEASE_TICKET_LABEL and HOTFIX_TICKET_LABEL must differ');
    if (!forgeUrl || !forgeToken) throw new Error('RELEASE_TICKETS needs FORGE_URL and FORGE_TOKEN');
  }
  const npmArtifactStatusDirectory = env.FORGEJO_NPM_ARTIFACT_STATUS_DIR || null;
  if (npmArtifactStatusDirectory && (forge !== 'forgejo' || !validNpmStatusDirectory(npmArtifactStatusDirectory)))
    throw new Error('FORGEJO_NPM_ARTIFACT_STATUS_DIR needs a normalized absolute directory and Forgejo');
  if (releaseCommandRecord) {
    if (forge !== 'forgejo') throw new Error('FORGEJO_RELEASE_COMMAND_RECORD needs Forgejo');
    if (!releaseAllowedSenders.size || ![...releaseRepos.keys()].some((repo) => allowedRepos.has(repo.toLowerCase())))
      throw new Error(
        'FORGEJO_RELEASE_COMMAND_RECORD needs an authorized sender and a repository in RELEASE_REPOS and ALLOWED_REPOS',
      );
  }
  const holdFrom = env.FORGEJO_RELEASE_HOLD_FROM;
  const releaseHoldFrom = holdFrom ? parseCommentTime(holdFrom) : null;
  if (holdFrom && (!releaseCommandRecord || releaseHoldFrom === null))
    throw new Error('FORGEJO_RELEASE_HOLD_FROM needs an RFC3339 timestamp and FORGEJO_RELEASE_COMMAND_RECORD=1');
  const proposalFrom = env.FORGEJO_RELEASE_PROPOSAL_FROM;
  const releaseProposalFrom = proposalFrom ? parseCommentTime(proposalFrom) : null;
  if (proposalFrom && (!releaseCommandRecord || releaseProposalFrom === null || releaseHoldFrom !== null))
    throw new Error(
      'FORGEJO_RELEASE_PROPOSAL_FROM needs an RFC3339 timestamp, FORGEJO_RELEASE_COMMAND_RECORD=1, and no held-intent cutoff',
    );
  // The opt-in timestamp is also a replay cutoff, independent of publishing or release-command admission.
  const planFrom = env.FORGEJO_RELEASE_PLAN_FROM;
  const releasePlanFrom = planFrom === undefined ? null : parseCommentTime(planFrom);
  if (
    planFrom !== undefined &&
    (releasePlanFrom === null ||
      forge !== 'forgejo' ||
      !releaseAllowedSenders.size ||
      ![...releaseRepos.keys()].some((repo) => allowedRepos.has(repo.toLowerCase())))
  )
    throw new Error('FORGEJO_RELEASE_PLAN_FROM needs an RFC3339 cutoff, Forgejo, and an authorized release scope');
  // Off by default: release candidates are produced before 1.0.0, so the breaking-major proposal must not run yet.
  const breakingMajorValue = env.RELEASE_BREAKING_MAJOR_PROPOSAL || 'off';
  if (breakingMajorValue !== 'off' && breakingMajorValue !== 'on')
    throw new Error('RELEASE_BREAKING_MAJOR_PROPOSAL must be on or off');
  const releaseBreakingMajorProposal = breakingMajorValue === 'on';
  const releasePlanProfile = env.FORGEJO_RELEASE_PLAN_PROFILE || null;
  if (releasePlanProfile && (!UUID.test(releasePlanProfile) || releasePlanFrom === null || !forgeUrl || !forgeToken))
    throw new Error(
      'FORGEJO_RELEASE_PLAN_PROFILE needs a dedicated OpenHands profile UUID, FORGEJO_RELEASE_PLAN_FROM, and Forgejo access',
    );
  const hotfixFrom = env.FORGEJO_HOTFIX_HOLD_FROM;
  const hotfixHoldFrom = hotfixFrom ? parseCommentTime(hotfixFrom) : null;
  if (
    hotfixFrom &&
    (hotfixHoldFrom === null ||
      forge !== 'forgejo' ||
      !humanLogin ||
      ![...releaseRepos.keys()].some((repo) => allowedRepos.has(repo.toLowerCase())))
  )
    throw new Error(
      'FORGEJO_HOTFIX_HOLD_FROM needs an RFC3339 timestamp, Forgejo, HUMAN_LOGIN and a release repository',
    );
  const hotfixStageRoute = env.FORGEJO_HOTFIX_STAGE_ROUTE || null;
  const hotfixStageCutoff = env.FORGEJO_HOTFIX_STAGE_FROM || null;
  const hotfixStageFrom = hotfixStageCutoff ? parseCommentTime(hotfixStageCutoff) : null;
  const hotfixStageOrigin = forgeUrl && hotfixStageRoute ? URL.parse(forgeUrl) : null;
  if (
    (hotfixStageRoute || hotfixStageCutoff) &&
    (!hotfixStageRoute ||
      hotfixStageFrom === null ||
      hotfixHoldFrom === null ||
      hotfixStageFrom < hotfixHoldFrom ||
      !forgeUrl ||
      !forgeToken ||
      !/^[\x21-\x7e]{1,512}$/.test(forgeToken) ||
      hotfixStageOrigin?.protocol !== 'https:' ||
      hotfixStageOrigin.pathname !== '/' ||
      hotfixStageOrigin.search ||
      hotfixStageOrigin.hash ||
      hotfixStageOrigin.username ||
      hotfixStageOrigin.password)
  )
    throw new Error(
      'Hotfix staging needs FORGEJO_HOTFIX_STAGE_ROUTE, FORGEJO_HOTFIX_STAGE_FROM after the hold cutoff, and HTTPS Forgejo access',
    );
  return {
    npmArtifactStatusDirectory,
    releaseRepos,
    releaseAllowedSenders,
    releaseCommandRecord,
    releaseTickets,
    releaseHoldFrom,
    releaseProposalFrom,
    releasePlanFrom,
    releasePlanProfile,
    releaseBreakingMajorProposal,
    hotfixHoldFrom,
    hotfixStageRoute,
    hotfixStageFrom,
  };
}
