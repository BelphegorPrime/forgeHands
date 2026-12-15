import type { DirectConfig, Job } from '../types.ts';
import type { Forge, Issue } from '../types/forge.ts';
import { parseReleaseRequest } from './request.ts';
import { renderTag } from './semver.ts';
import { resolveReleaseVersion } from './version.ts';

type Policy = Pick<
  DirectConfig,
  | 'forge'
  | 'forgeAccess'
  | 'allowedRepos'
  | 'allowedSenders'
  | 'releaseAllowedSenders'
  | 'releaseRepos'
  | 'routes'
  | 'holdLabel'
  | 'blockedLabel'
  | 'operatorLabel'
>;
type Reads = Pick<Forge, 'kind' | 'getReleaseIssue' | 'releaseDependencies' | 'listTags'>;
type Reason =
  | 'unsupported_source'
  | 'unverified_admission'
  | 'authorization_changed'
  | 'request_changed'
  | 'issue_unavailable'
  | 'issue_not_eligible'
  | 'dependencies_unavailable'
  | 'dependencies_open'
  | 'tags_unavailable'
  | 'version_invalid';
type Context = {
  repository: string;
  issue: number;
  label: string;
  actor: string;
  deliveryId: string;
  version: string;
  tag: string;
  /** Parsed previous SemVer, and exact matching observed tag for commit-range binding. */
  previous: string | null;
  baselineTag: string | null;
};
type Outcome = { status: 'blocked'; reason: Reason } | { status: 'ready'; plan: Context };
const blocked = (reason: Reason): Outcome => ({ status: 'blocked', reason });

/**
 * Fresh, read-only snapshot for a future dedicated preparation caller. This does not start a conversation,
 * reserve another slot or approve any write. The caller must enforce worker isolation and the persisted slot.
 * Scope to the adapter with exact native added-label history and strict dependency reads; Forgejo's
 * current signed-comment release path has separate provenance and does not use this validator.
 */
export async function validateLegacyReleaseStart(job: Job, config: Policy, forge: Reads): Promise<Outcome> {
  const { event, releaseAuthorization: admission } = job;
  if (config.forge !== 'gitlab' || forge.kind !== 'gitlab' || event?.source !== 'gitlab')
    return blocked('unsupported_source');
  if (
    !admission ||
    job.heldRelease !== true ||
    job.status !== 'queued' ||
    job.conversation_id != null ||
    event.type !== 'issues.labeled' ||
    event.ci ||
    event.bot ||
    event.pull_request ||
    event.epic ||
    Object.hasOwn(event, 'restart') ||
    event.native_label_added != null ||
    event.label !== admission.label ||
    job.label !== admission.label ||
    !Array.isArray(event.issue?.labels) ||
    !event.issue.labels.includes(admission.label) ||
    !Number.isSafeInteger(admission.issue) ||
    admission.issue < 1 ||
    event.issue.number !== admission.issue ||
    !admission.deliveryId.trim() ||
    !admission.login ||
    event.sender?.login?.toLowerCase() !== admission.login ||
    admission.repository !== event.repository?.full_name
  )
    return blocked('unverified_admission');

  const { issue, label, login, deliveryId } = admission;
  const repository = admission.repository.toLowerCase();
  const settings = [...config.releaseRepos].filter(([name]) => name.toLowerCase() === repository);
  if (
    !config.forgeAccess ||
    settings.length !== 1 ||
    !config.allowedRepos.has(repository) ||
    config.routes.get(label)?.kind !== 'release' ||
    !config.releaseAllowedSenders.has(login) ||
    (config.allowedSenders !== null && !config.allowedSenders.has(login))
  )
    return blocked('authorization_changed');
  if (!forge.getReleaseIssue) return blocked('issue_unavailable');
  if (!forge.releaseDependencies) return blocked('dependencies_unavailable');

  const eligible = (ticket: Issue) =>
    ticket?.number === issue &&
    ticket.state === 'open' &&
    ticket.pull_request == null &&
    typeof ticket.title === 'string' &&
    typeof ticket.body === 'string' &&
    Array.isArray(ticket.labels) &&
    ticket.labels.every((entry) => typeof entry?.name === 'string') &&
    ticket.labels.filter((entry) => entry.name === label).length === 1 &&
    !ticket.labels.some((entry) => [config.holdLabel, config.blockedLabel, config.operatorLabel].includes(entry.name));

  let ticket: Issue;
  try {
    ticket = await forge.getReleaseIssue(repository, issue);
  } catch {
    return blocked('issue_unavailable');
  }
  if (!eligible(ticket)) return blocked('issue_not_eligible');

  let dependencies: Awaited<ReturnType<NonNullable<Forge['releaseDependencies']>>>;
  try {
    dependencies = await forge.releaseDependencies(repository, issue);
  } catch {
    return blocked('dependencies_unavailable');
  }
  if (
    !Array.isArray(dependencies) ||
    dependencies.some((entry) => entry?.state !== 'open' && entry?.state !== 'closed')
  )
    return blocked('dependencies_unavailable');
  if (dependencies.some((entry) => entry.state === 'open')) return blocked('dependencies_open');

  let tags: string[];
  try {
    tags = await forge.listTags(repository);
  } catch {
    return blocked('tags_unavailable');
  }
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string' || !tag.trim()))
    return blocked('tags_unavailable');

  // Do not use the webhook text or proceed if an issue changed while gathering release evidence.
  try {
    const current = await forge.getReleaseIssue(repository, issue);
    if (!eligible(current) || current.title !== ticket.title || current.body !== ticket.body)
      return blocked('issue_not_eligible');
  } catch {
    return blocked('issue_unavailable');
  }

  // A later editor does not inherit the original actor's approval for a different version or bump.
  if (typeof event.issue.title !== 'string' || typeof event.issue.body !== 'string')
    return blocked('unverified_admission');
  const admittedRequest = parseReleaseRequest(event.issue.title, event.issue.body);
  const currentRequest = parseReleaseRequest(ticket.title!, ticket.body!);
  if (!admittedRequest.ok || !currentRequest.ok) return blocked('version_invalid');
  if (JSON.stringify(admittedRequest.request) !== JSON.stringify(currentRequest.request))
    return blocked('request_changed');

  const { tagPattern, prereleaseIdentifier } = settings[0][1];
  const resolved = resolveReleaseVersion({
    title: ticket.title!,
    body: ticket.body!,
    tags,
    tagPattern,
    prereleaseIdentifier,
  });
  if (!resolved.ok) return blocked('version_invalid');
  const baselineTag = resolved.previous === null ? null : renderTag(tagPattern, resolved.previous);
  if (baselineTag !== null && !tags.includes(baselineTag)) return blocked('tags_unavailable');
  return {
    status: 'ready',
    plan: {
      repository,
      issue,
      label,
      actor: login,
      deliveryId,
      version: resolved.version,
      tag: resolved.tag,
      previous: resolved.previous,
      baselineTag,
    },
  };
}
