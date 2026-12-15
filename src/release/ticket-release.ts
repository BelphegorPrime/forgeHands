import type { Forge, Label } from '../types/forge.ts';
import type { ReleaseRepoSettings } from '../types.ts';
import type { MergedPullEvent } from '../webhook/merged-pull.ts';
import { compareSemVer, formatSemVer, matchTag, parseSemVer, renderTag, type SemVer } from './semver.ts';
import { latestVersion } from './semver.ts';
import { RELEASE_SUGGESTED_LABEL } from './suggestion.ts';
import { releasedStates, type TicketJournal } from './ticket-journal.ts';

export type TicketKind = 'release' | 'hotfix';

export interface TicketPlan {
  kind: TicketKind;
  repository: string;
  pullRequest: number;
  mergeCommitSha: string;
  tag: string;
  version: string;
  prerelease: boolean;
  body: string;
  /** The ticket to close after a successful release: the closing issue that carries the same release or hotfix label. */
  ticket: number | null;
  /** Every issue the pull request closes: the release-suggested label comes off them once the tag is confirmed. */
  closes: number[];
  /** How long the artifact may take after the tag (artifact_check.timeout_minutes); null when the repository has no artifact check. */
  artifactTimeoutMs: number | null;
}

const defaultArtifactTimeoutMinutes = 60;

/** A refusal names one fixed reason; `note` is the words for the human, only where a refusal needs one (the final gate). */
export type TicketDecision = { status: 'plan'; plan: TicketPlan } | { status: 'ignored' | 'blocked'; reason: string; note?: string };

export interface TicketLabels {
  releaseLabel: string;
  hotfixLabel: string;
}

export interface TicketInput {
  merge: MergedPullEvent;
  settings: ReleaseRepoSettings | undefined;
  labels: TicketLabels;
  /** HUMAN_LOGIN plus RELEASE_ALLOWED_SENDERS. */
  releaseAllowedSenders: Set<string>;
  /** ALLOWED_SENDERS when it is set; null otherwise. */
  allowedSenders: Set<string> | null;
  /** FORGEHANDS_REPOSITORY (lower case): the one repository whose final versions need a green end-to-end run on their last candidate. */
  forgehandsRepository?: string | null;
  /** The recorded end-to-end result of a candidate version (true green, false red, undefined none); read from the ledger. */
  candidateGreen?: (version: string) => boolean | undefined;
}

const maxSectionBytes = 64 * 1024;
const maxVersionFiles = 10;
const hotfixLine = /^release\/(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const fullSha = /^[0-9a-f]{40}$/;

// The forge calls the ticket release needs. A forge without one of them cannot run it, so the release is refused before any write.
export type TicketForge = Required<
  Pick<
    Forge,
    | 'getRepository'
    | 'readFile'
    | 'listTags'
    | 'commitStatusPage'
    | 'labelsOf'
    | 'tagCommit'
    | 'createTag'
    | 'releaseByTag'
    | 'createRelease'
    | 'addComment'
    | 'closeIssue'
  >
> &
  // Optional: without them the release still runs, and the suggestion label is simply not cleared.
  Partial<Pick<Forge, 'removeLabel' | 'issuesWithLabel'>>;

export function ticketForgeOf(forge: Forge): TicketForge | null {
  const { getRepository, readFile, listTags, commitStatusPage, labelsOf, tagCommit, createTag } = forge;
  const { releaseByTag, createRelease, addComment, closeIssue, removeLabel, issuesWithLabel } = forge;
  if (
    !getRepository ||
    !readFile ||
    !listTags ||
    !commitStatusPage ||
    !labelsOf ||
    !tagCommit ||
    !createTag ||
    !releaseByTag ||
    !createRelease ||
    !addComment ||
    !closeIssue
  )
    return null;
  return {
    getRepository: getRepository.bind(forge),
    readFile: readFile.bind(forge),
    listTags: listTags.bind(forge),
    commitStatusPage: commitStatusPage.bind(forge),
    labelsOf: labelsOf.bind(forge),
    tagCommit: tagCommit.bind(forge),
    createTag: createTag.bind(forge),
    releaseByTag: releaseByTag.bind(forge),
    createRelease: createRelease.bind(forge),
    addComment: addComment.bind(forge),
    closeIssue: closeIssue.bind(forge),
    removeLabel: removeLabel?.bind(forge),
    issuesWithLabel: issuesWithLabel?.bind(forge),
  };
}

/**
 * Decide whether a merged pull request is a release or hotfix ticket and, if so, read everything the release needs
 * from the merge commit. Reads only: nothing is written here. Every refusal names one fixed reason.
 */
export async function prepareTicketRelease(input: TicketInput, forge: TicketForge): Promise<TicketDecision> {
  const { merge, settings, labels } = input;
  const isRelease = merge.labels.includes(labels.releaseLabel);
  const isHotfix = merge.labels.includes(labels.hotfixLabel);
  if (isRelease && isHotfix) return { status: 'blocked', reason: 'ambiguous_ticket_label' };
  if (!isRelease && !isHotfix) return { status: 'ignored', reason: 'no_ticket_label' };
  if (
    !input.releaseAllowedSenders.has(merge.merger) ||
    (input.allowedSenders !== null && !input.allowedSenders.has(merge.merger))
  )
    return { status: 'ignored', reason: 'merger_not_authorized' };
  if (!settings) return { status: 'ignored', reason: 'repository_not_in_release_repos' };
  if (settings.requiredChecks === undefined) return { status: 'blocked', reason: 'required_checks_unset' };

  const kind: TicketKind = isHotfix ? 'hotfix' : 'release';
  const repo = await forge.getRepository(merge.repository);
  let line: { major: number; minor: number } | null = null;
  if (kind === 'release') {
    if (merge.baseRef !== repo.default_branch) return { status: 'blocked', reason: 'not_default_branch' };
  } else {
    const match = hotfixLine.exec(merge.baseRef);
    if (!match) return { status: 'blocked', reason: 'not_release_line' };
    line = { major: Number(match[1]), minor: Number(match[2]) };
  }

  const version = await readVersion(forge, merge, settings);
  if (!version.ok) return { status: 'blocked', reason: version.reason };
  const v = version.value;
  if (line && (v.major !== line.major || v.minor !== line.minor))
    return { status: 'blocked', reason: 'version_not_on_line' };
  if (v.prerelease.length > 0 && kind === 'hotfix') return { status: 'blocked', reason: 'hotfix_prerelease' };

  const tag = renderTag(settings.tagPattern, formatSemVer(v));
  const tags = await forge.listTags(merge.repository);
  // A tag that already exists is not a new version: the executor checks that it is the same commit.
  if (!tags.includes(tag)) {
    const newer = await newerThanLatest(v, tags, settings.tagPattern, line);
    if (!newer.ok) return { status: 'blocked', reason: newer.reason };
  }
  // ForgeHands' own final version is tagged only after a green end-to-end run on its last candidate (docs/decisions.md). Other repositories
  // have no run of their own to show, so they are not gated.
  if (
    kind === 'release' &&
    v.prerelease.length === 0 &&
    input.forgehandsRepository === merge.repository.toLowerCase()
  ) {
    const gate = candidateGate(v, tags, settings.tagPattern, input.candidateGreen ?? (() => undefined));
    if (!gate.ok) return { status: 'blocked', reason: gate.reason, note: gate.note };
  }

  const section = await changelogSection(forge, merge, settings, formatSemVer(v));
  if (!section.ok) return { status: 'blocked', reason: section.reason };

  const checks = await requiredChecksGreen(forge, merge.repository, merge.mergeCommitSha, settings.requiredChecks);
  if (!checks.ok) return { status: 'blocked', reason: checks.reason };

  return {
    status: 'plan',
    plan: {
      kind,
      repository: merge.repository,
      pullRequest: merge.pullRequest,
      mergeCommitSha: merge.mergeCommitSha,
      tag,
      version: formatSemVer(v),
      prerelease: v.prerelease.length > 0,
      body: section.value + '\n\nCommit: ' + merge.mergeCommitSha,
      ticket: await closingTicket(forge, merge, labels),
      closes: merge.closingIssues,
      artifactTimeoutMs: settings.artifact
        ? (settings.artifact.timeoutMinutes ?? defaultArtifactTimeoutMinutes) * 60_000
        : null,
    },
  };
}

type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

export type CandidateGate = { ok: true } | { ok: false; reason: 'e2e_candidate_missing' | 'e2e_candidate_red'; note: string };

// The last candidate of a final version is its highest tagged prerelease. Its last end-to-end run must be green in the ledger; the note names it.
export function candidateGate(
  v: SemVer,
  tags: string[],
  tagPattern: string,
  greenOf: (version: string) => boolean | undefined,
): CandidateGate {
  const core = formatSemVer({ ...v, prerelease: [] });
  let last: SemVer | null = null;
  for (const tag of tags) {
    const found = matchTag(tag, tagPattern);
    if (!found || found.prerelease.length === 0 || formatSemVer({ ...found, prerelease: [] }) !== core) continue;
    if (last === null || compareSemVer(found, last) > 0) last = found;
  }
  if (last === null)
    return {
      ok: false,
      reason: 'e2e_candidate_missing',
      note: `${core} is refused: no release candidate of ${core} is tagged, so no end-to-end run of one is on record. Run the end-to-end suite on the last candidate first.`,
    };
  const candidate = formatSemVer(last);
  const green = greenOf(candidate);
  if (green === true) return { ok: true };
  if (green === false)
    return {
      ok: false,
      reason: 'e2e_candidate_red',
      note: `${core} is refused: the last end-to-end run of its last candidate ${candidate} is red. Fix it, make a new candidate and run the suite on it.`,
    };
  return {
    ok: false,
    reason: 'e2e_candidate_missing',
    note: `${core} is refused: the end-to-end run of its last candidate ${candidate} is missing from the ledger. Run the end-to-end suite on ${candidate} first.`,
  };
}

async function readVersion(forge: TicketForge, merge: MergedPullEvent, settings: ReleaseRepoSettings) {
  const versions = new Set<string>();
  if (settings.versionFiles.length === 0 || settings.versionFiles.length > maxVersionFiles)
    return { ok: false, reason: 'version_files_unset' } as const;
  for (const path of settings.versionFiles) {
    const file = await forge.readFile(merge.repository, path, merge.mergeCommitSha);
    if (!file) return { ok: false, reason: 'version_file_missing' } as const;
    const text = Buffer.from(file.content, 'base64').toString('utf8');
    const read = versionOf(path, text);
    if (read === null) return { ok: false, reason: 'unsupported_version_file' } as const;
    versions.add(read);
  }
  if (versions.size !== 1) return { ok: false, reason: 'version_files_disagree' } as const;
  const parsed = parseSemVer([...versions][0]);
  return parsed ? ({ ok: true, value: parsed } as const) : ({ ok: false, reason: 'version_not_semver' } as const);
}

// JSON files carry a top-level "version"; YAML files a "version:" line. Anything else is refused rather than guessed.
function versionOf(path: string, text: string): string | null {
  if (path.endsWith('.json')) {
    try {
      const value = (JSON.parse(text) as { version?: unknown }).version;
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }
  if (path.endsWith('.yaml') || path.endsWith('.yml')) {
    const line = /^version:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/m.exec(text);
    return line ? line[1] : null;
  }
  return null;
}

async function newerThanLatest(
  v: SemVer,
  tags: string[],
  tagPattern: string,
  line: { major: number; minor: number } | null,
): Promise<Result<true>> {
  if (line === null) {
    const latest = latestVersion(tags, tagPattern);
    return latest && compareSemVer(v, latest) <= 0
      ? { ok: false, reason: 'version_not_newer' }
      : { ok: true, value: true };
  }
  // A hotfix needs a release on its line to patch, and a patch number above every earlier one on that line.
  const onLine = tags
    .map((tag) => matchTag(tag, tagPattern))
    .filter((found): found is SemVer => found !== null && found.major === line.major && found.minor === line.minor)
    .filter((found) => found.prerelease.length === 0);
  if (onLine.length === 0) return { ok: false, reason: 'no_release_on_line' };
  const latest = onLine.reduce((a, b) => (compareSemVer(a, b) >= 0 ? a : b));
  return compareSemVer(v, latest) <= 0 ? { ok: false, reason: 'version_not_newer' } : { ok: true, value: true };
}

// The section of the changelog for this version, read at the merge commit. Its heading names the version, with or without v and brackets.
async function changelogSection(
  forge: TicketForge,
  merge: MergedPullEvent,
  settings: ReleaseRepoSettings,
  version: string,
): Promise<Result<string>> {
  const file = await forge.readFile(merge.repository, settings.changelogPath, merge.mergeCommitSha);
  if (!file) return { ok: false, reason: 'changelog_missing' };
  const text = Buffer.from(file.content, 'base64').toString('utf8');
  const lines = text.split('\n');
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const heading = new RegExp('^##\\s+\\[?v?' + escaped + '\\]?(?:\\s|$)');
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return { ok: false, reason: 'changelog_section_missing' };
  const next = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
  const section = lines
    .slice(start + 1, next < 0 ? lines.length : next)
    .join('\n')
    .trim();
  if (!section) return { ok: false, reason: 'changelog_section_missing' };
  return section.length > maxSectionBytes
    ? { ok: false, reason: 'changelog_section_too_large' }
    : { ok: true, value: section };
}

// Every required context must be green at the merge commit. The inventory must be complete: a partial read never counts as green.
async function requiredChecksGreen(
  forge: TicketForge,
  repository: string,
  sha: string,
  required: string[],
): Promise<Result<true>> {
  if (required.length === 0) return { ok: true, value: true };
  const latest = new Map<string, string>();
  let seen = 0;
  let total: number | null = null;
  for (let page = 1; page <= 20; page++) {
    const read = await forge.commitStatusPage(repository, sha, page, 50);
    const rows = (read.body as { statuses?: unknown } | null)?.statuses;
    if (!Array.isArray(rows)) return { ok: false, reason: 'status_inventory_unreadable' };
    if (read.total === null || !/^\d+$/.test(read.total)) return { ok: false, reason: 'status_inventory_unreadable' };
    total = Number(read.total);
    for (const row of rows as { context?: unknown; status?: unknown }[]) {
      seen++;
      // The forge lists the newest status of a context first; the first one seen decides.
      if (typeof row.context === 'string' && typeof row.status === 'string' && !latest.has(row.context))
        latest.set(row.context, row.status);
    }
    if (!read.next) break;
  }
  if (total === null || seen !== total) return { ok: false, reason: 'status_inventory_incomplete' };
  for (const name of required)
    if (latest.get(name) !== 'success') return { ok: false, reason: 'required_check_not_green' };
  return { ok: true, value: true };
}

// The ticket is an issue named by a closing keyword that also carries the same label. Its label, not the body, makes it a ticket.
async function closingTicket(forge: TicketForge, merge: MergedPullEvent, labels: TicketLabels): Promise<number | null> {
  for (const number of merge.closingIssues) {
    try {
      const names = (await forge.labelsOf(merge.repository, number)).map((label) => label.name);
      if (names.includes(labels.releaseLabel) || names.includes(labels.hotfixLabel)) return number;
    } catch {
      // A ticket that cannot be read is not closed; the pull request still gets the feedback.
    }
  }
  return null;
}

export interface ExecuteDeps {
  forge: TicketForge;
  journal: TicketJournal;
  instance: string;
  logger: { error(message: string, ...rest: unknown[]): void };
  /** Clock for the artifact deadline; the default is the wall clock, which survives a restart. */
  now?: () => number;
}

export type ExecuteResult =
  { status: 'released' | 'already_released'; tag: string } | { status: 'blocked'; reason: string };

/**
 * Write the tag and the release, then read both back. A lost response is read back, never sent again in the same attempt;
 * a second run after a restart continues from the journal and changes nothing that is already there.
 */
export async function executeTicketRelease(plan: TicketPlan, deps: ExecuteDeps): Promise<ExecuteResult> {
  const { forge, journal, instance } = deps;
  const { repository, tag, mergeCommitSha } = plan;
  if (!fullSha.test(mergeCommitSha)) return { status: 'blocked', reason: 'invalid_merge_commit' };
  let record;
  try {
    record = await journal.read(instance, repository, tag, mergeCommitSha);
  } catch {
    return { status: 'blocked', reason: 'journal_unavailable' };
  }
  if (record && releasedStates.has(record.state)) {
    await clearReleaseSuggestions(forge, plan, deps.logger);
    return { status: 'already_released', tag };
  }

  const existing = await forge.tagCommit(repository, tag);
  if (existing !== null && existing !== mergeCommitSha) return { status: 'blocked', reason: 'tag_conflict' };
  if (existing === null) {
    try {
      await forge.createTag(repository, tag, mergeCommitSha);
    } catch {
      // Read back below: the tag may exist although the answer was lost.
    }
    if ((await forge.tagCommit(repository, tag)) !== mergeCommitSha)
      return { status: 'blocked', reason: 'tag_unconfirmed' };
  }
  // What a later step needs without another read: the version, the release pull request and the closing issue.
  const fields = {
    version: plan.version,
    pullRequest: plan.pullRequest,
    ...(plan.ticket === null ? {} : { ticket: plan.ticket }),
  };
  if (record?.state !== 'tagged') {
    await journal.write(instance, { state: 'tagged', repository, tag, commitSha: mergeCommitSha, ...fields });
  }

  const release = await forge.releaseByTag(repository, tag);
  if (release !== null) {
    const row = release as { tag_name?: unknown; draft?: unknown };
    if (row.tag_name !== tag || row.draft !== false) return { status: 'blocked', reason: 'release_conflict' };
  } else {
    try {
      await forge.createRelease(repository, {
        tag,
        commitSha: mergeCommitSha,
        name: tag,
        body: plan.body,
        prerelease: plan.prerelease,
      });
    } catch {
      // Read back below.
    }
    const confirmed = await forge.releaseByTag(repository, tag);
    if (confirmed === null) return { status: 'blocked', reason: 'release_unconfirmed' };
  }
  // With an artifact check the release waits for its artifact; the watch in artifact-watch.ts continues from this record.
  const now = deps.now ?? Date.now;
  await journal.write(
    instance,
    plan.artifactTimeoutMs === null
      ? { state: 'released', repository, tag, commitSha: mergeCommitSha, ...fields }
      : {
          state: 'awaiting_artifact',
          repository,
          tag,
          commitSha: mergeCommitSha,
          ...fields,
          deadline: now() + plan.artifactTimeoutMs,
        },
  );
  await clearReleaseSuggestions(forge, plan, deps.logger);

  // The feedback is best effort: the release exists already, so a failed comment or close never undoes it.
  const note = `${plan.kind === 'hotfix' ? 'Hotfix' : 'Release'} ${tag} is published at ${mergeCommitSha}.`;
  await forge
    .addComment(repository, plan.pullRequest, note)
    .catch((error) => deps.logger.error('ticket feedback failed', error));
  if (plan.ticket !== null) {
    await forge
      .addComment(repository, plan.ticket, note)
      .catch((error) => deps.logger.error('ticket feedback failed', error));
    await forge.closeIssue(repository, plan.ticket).catch((error) => deps.logger.error('ticket close failed', error));
  }
  return { status: 'released', tag };
}

// A release that is tagged has realized the planner's suggestion, so the informational label comes off. It is taken from the open
// tickets that carry it and from the issues this pull request closes. Best effort: the tag already exists, so a failure only logs.
async function clearReleaseSuggestions(forge: TicketForge, plan: TicketPlan, logger: ExecuteDeps['logger']) {
  if (!forge.removeLabel) return;
  const { removeLabel } = forge;
  const candidates = new Map<number, Label[]>();
  try {
    if (forge.issuesWithLabel) {
      for (const issue of await forge.issuesWithLabel(plan.repository, RELEASE_SUGGESTED_LABEL, 100))
        candidates.set(issue.number, issue.labels ?? []);
    }
  } catch (error) {
    logger.error('release suggestion lookup failed', error);
  }
  for (const number of plan.closes) {
    if (candidates.has(number)) continue;
    try {
      candidates.set(number, await forge.labelsOf(plan.repository, number));
    } catch (error) {
      logger.error('release suggestion lookup failed', error);
    }
  }
  for (const [number, labels] of candidates) {
    const label = labels.find((entry) => entry?.name === RELEASE_SUGGESTED_LABEL);
    if (!label) continue;
    await removeLabel(plan.repository, number, label, 'issue').catch((error) =>
      logger.error('release suggestion label removal failed', error),
    );
  }
}

export interface TicketMergeInput {
  merge: MergedPullEvent;
  settings: ReleaseRepoSettings | undefined;
  labels: TicketLabels;
  releaseAllowedSenders: Set<string>;
  allowedSenders: Set<string> | null;
  forgehandsRepository?: string | null;
  candidateGreen?: (version: string) => boolean | undefined;
  forge: TicketForge;
  journal: TicketJournal;
  instance: string;
  /** DRY_RUN: the decision reads run as usual, and nothing is written. */
  dry: boolean;
  logger: ExecuteDeps['logger'];
  /** Says a refusal with a note to the human, on the release pull request (the hand-over). Not called in a dry run. */
  refuse?: (merge: MergedPullEvent, note: string) => Promise<unknown>;
}

/** One merged pull request, end to end: decide from the forge's facts, then write the tag and release unless this is a dry run. */
export async function handleTicketMerge(input: TicketMergeInput): Promise<{ status: string; reason?: string }> {
  const decision = await prepareTicketRelease(input, input.forge);
  if (decision.status !== 'plan') {
    if (decision.status === 'blocked' && decision.note !== undefined && !input.dry)
      await input.refuse?.(input.merge, decision.note).catch((error) => input.logger.error('refusal failed', error));
    return decision.status === 'blocked' ? { status: 'blocked', reason: decision.reason } : decision;
  }
  if (input.dry) return { status: 'dry_run', reason: decision.plan.tag };
  const result = await executeTicketRelease(decision.plan, input);
  return result.status === 'blocked' ? { status: 'blocked', reason: result.reason } : { status: result.status };
}
