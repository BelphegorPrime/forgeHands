import { createHash } from 'node:crypto';
import { isBoundedToken, isCanonicalUuid, isExactDigest, isExactSha } from '../utils/redact.ts';

// These lists are closed on purpose: an audit row may only carry a policy-independent code, never forge, prompt, comment or review text.
export const AUDIT_EVENT_TYPES = [
  'issue',
  'route',
  'dispatch',
  'retry',
  'state',
  'review',
  'hold',
  'handover',
  'resolution',
  'merge',
  'revert',
  'control',
] as const;
export const AUDIT_OUTCOMES = ['observed', 'intent', 'accepted', 'rejected', 'unknown'] as const;
export const AUDIT_ACTORS = ['system', 'agent', 'operator', 'unknown'] as const;
export const AUDIT_SOURCES = ['forgejo', 'openhands', 'forgehands'] as const;
export const AUDIT_REASON_CODES = [
  'observed',
  'requested',
  'accepted',
  'rejected',
  'unknown',
  'policy',
  'retry',
  'timeout',
  'completed',
  'failed',
  'reconciled',
] as const;
export const AUDIT_GAP_KINDS = [
  'legacy',
  'corrupt_record',
  'unsupported_record',
  'missing_sequence',
  'unpaired_intent',
  'write_failed',
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];
export type AuditActor = (typeof AUDIT_ACTORS)[number];
export type AuditSource = (typeof AUDIT_SOURCES)[number];
export type AuditReasonCode = (typeof AUDIT_REASON_CODES)[number];
export type AuditGapKind = (typeof AUDIT_GAP_KINDS)[number];

/**
 * The producer's own identity for an external record. It is only used to derive `eventId` and is never copied into an event:
 * producer kind plus bounded numeric ids, a canonical UUID, a SHA-256 digest or an exact commit SHA, so a title, URL or secret cannot become an identity.
 */
export interface AuditSourceKey {
  producer: AuditSource;
  repository?: string;
  issue?: number;
  pullRequest?: number;
  comment?: number;
  review?: number;
  attemptId?: string;
  digest?: string;
  revision?: string;
}

/** An explicit, policy-independent scope. No free text or URL can stand in for one of these kinds. */
export type AuditScope =
  | { kind: 'global' }
  | { kind: 'route'; route: string }
  | { kind: 'repository'; repository: string }
  | { kind: 'ticket'; repository: string; issue: number }
  | { kind: 'pull_request'; repository: string; pullRequest: number };

/** Provenance that is safe to retain: a numeric forge id or an exact commit SHA, never review or comment text. */
export type AuditEvidence =
  | { kind: 'review'; id: number }
  | { kind: 'comment'; id: number }
  | { kind: 'pull_request'; id: number }
  | { kind: 'revision'; sha: string };

export interface AuditInput {
  sourceKey: AuditSourceKey;
  correlationId: string;
  causationId?: string;
  repository?: string;
  issue?: number;
  pullRequest?: number;
  attemptId?: string;
  route?: string;
  stage?: string;
  revision?: string;
  workflowRevision?: string;
  policyDigest?: string;
  scope?: AuditScope;
  actor: AuditActor;
  source: AuditSource;
  type: AuditEventType;
  outcome: AuditOutcome;
  reasonCode: AuditReasonCode;
  occurredAt: number;
  evidence?: AuditEvidence[];
}

export interface AuditEvent {
  schemaVersion: 1;
  eventId: string;
  sequence: number;
  correlationId: string;
  causationId?: string;
  repository?: string;
  issue?: number;
  pullRequest?: number;
  attemptId?: string;
  route?: string;
  stage?: string;
  revision?: string;
  workflowRevision?: string;
  policyDigest?: string;
  scope?: AuditScope;
  actor: AuditActor;
  source: AuditSource;
  type: AuditEventType;
  outcome: AuditOutcome;
  reasonCode: AuditReasonCode;
  occurredAt: string;
  evidence?: AuditEvidence[];
}

/** A bounded marker of history that is incomplete or unlinkable. It carries scope only, never a payload. */
export interface AuditGap {
  kind: AuditGapKind;
  sequence?: number;
  time?: string;
  repository?: string;
  issue?: number;
  pullRequest?: number;
  correlationId?: string;
}

export interface AuditSnapshot {
  events: AuditEvent[];
  gaps: AuditGap[];
  retainedFromSequence: number;
  highWaterSequence: number;
}

export const AUDIT_SCHEMA_VERSION = 1 as const;

const REPOSITORY = /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/;
const TICKET_CORRELATION = /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}#(?:pr)?[1-9][0-9]*$/;
const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_EPOCH_MILLISECONDS = 253_402_300_799_999;
const MAX_EVIDENCE = 20;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isEpochMilliseconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MILLISECONDS;
}

function isCanonicalUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_UTC.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function isRepository(value: unknown): value is string {
  return typeof value === 'string' && REPOSITORY.test(value);
}

function isCorrelationId(value: unknown): value is string {
  return isCanonicalUuid(value) || (typeof value === 'string' && value.length <= 200 && TICKET_CORRELATION.test(value));
}

function isEventReference(value: unknown): value is string {
  return isExactDigest(value) || isCanonicalUuid(value);
}

function hasOnly(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function optionalRepository(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return isRepository(value) ? value : null;
}

function optionalPositiveInteger(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  return isPositiveInteger(value) ? value : null;
}

function optionalUuid(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return isCanonicalUuid(value) ? value : null;
}

function optionalSha(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return isExactSha(value) ? value : null;
}

function optionalDigest(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return isExactDigest(value) ? value : null;
}

function optionalToken(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return isBoundedToken(value, 32) ? value : null;
}

function optionalCausationId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return isEventReference(value) ? value : null;
}

function decodeSourceKey(value: unknown): AuditSourceKey | null {
  if (
    !isPlainObject(value) ||
    !hasOnly(value, [
      'producer',
      'repository',
      'issue',
      'pullRequest',
      'comment',
      'review',
      'attemptId',
      'digest',
      'revision',
    ])
  )
    return null;
  if (!isOneOf(AUDIT_SOURCES, value.producer)) return null;
  const repository = optionalRepository(value.repository);
  if (repository === null) return null;
  const issue = optionalPositiveInteger(value.issue);
  if (issue === null) return null;
  const pullRequest = optionalPositiveInteger(value.pullRequest);
  if (pullRequest === null) return null;
  const comment = optionalPositiveInteger(value.comment);
  if (comment === null) return null;
  const review = optionalPositiveInteger(value.review);
  if (review === null) return null;
  const attemptId = optionalUuid(value.attemptId);
  if (attemptId === null) return null;
  const digest = optionalDigest(value.digest);
  if (digest === null) return null;
  const revision = optionalSha(value.revision);
  if (revision === null) return null;
  const sourceKey: AuditSourceKey = { producer: value.producer };
  if (repository !== undefined) sourceKey.repository = repository;
  if (issue !== undefined) sourceKey.issue = issue;
  if (pullRequest !== undefined) sourceKey.pullRequest = pullRequest;
  if (comment !== undefined) sourceKey.comment = comment;
  if (review !== undefined) sourceKey.review = review;
  if (attemptId !== undefined) sourceKey.attemptId = attemptId;
  if (digest !== undefined) sourceKey.digest = digest;
  if (revision !== undefined) sourceKey.revision = revision;
  // A producer alone identifies nothing, so an empty key would let unrelated events collide.
  if (Object.keys(sourceKey).length === 1) return null;
  return sourceKey;
}

function decodeScope(value: unknown): AuditScope | null | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  const kind = value.kind;
  if (kind === 'global') return hasOnly(value, ['kind']) ? { kind } : null;
  if (kind === 'route')
    return hasOnly(value, ['kind', 'route']) && isBoundedToken(value.route, 32) ? { kind, route: value.route } : null;
  if (kind === 'repository')
    return hasOnly(value, ['kind', 'repository']) && isRepository(value.repository)
      ? { kind, repository: value.repository }
      : null;
  if (kind === 'ticket')
    return hasOnly(value, ['kind', 'repository', 'issue']) &&
      isRepository(value.repository) &&
      isPositiveInteger(value.issue)
      ? { kind, repository: value.repository, issue: value.issue }
      : null;
  if (kind === 'pull_request')
    return hasOnly(value, ['kind', 'repository', 'pullRequest']) &&
      isRepository(value.repository) &&
      isPositiveInteger(value.pullRequest)
      ? { kind, repository: value.repository, pullRequest: value.pullRequest }
      : null;
  return null;
}

function decodeEvidence(value: unknown): AuditEvidence[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE) return null;
  const evidence: AuditEvidence[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    if (item.kind === 'revision') {
      if (!hasOnly(item, ['kind', 'sha']) || !isExactSha(item.sha)) return null;
      evidence.push({ kind: 'revision', sha: item.sha });
      continue;
    }
    if (item.kind === 'review' || item.kind === 'comment' || item.kind === 'pull_request') {
      if (!hasOnly(item, ['kind', 'id']) || !isPositiveInteger(item.id)) return null;
      evidence.push({ kind: item.kind, id: item.id });
      continue;
    }
    return null;
  }
  return evidence;
}

function copyScope(scope: AuditScope): AuditScope {
  if (scope.kind === 'global') return { kind: 'global' };
  if (scope.kind === 'route') return { kind: 'route', route: scope.route };
  if (scope.kind === 'repository') return { kind: 'repository', repository: scope.repository };
  if (scope.kind === 'ticket') return { kind: 'ticket', repository: scope.repository, issue: scope.issue };
  return { kind: 'pull_request', repository: scope.repository, pullRequest: scope.pullRequest };
}

function copyEvidence(evidence: AuditEvidence[]): AuditEvidence[] {
  return evidence.map((item) =>
    item.kind === 'revision' ? { kind: 'revision', sha: item.sha } : { kind: item.kind, id: item.id },
  );
}

// The canonical key is a fixed-order tuple, so two callers that name the same record in a different property order still get the same id.
function auditEventId(type: AuditEventType, outcome: AuditOutcome, sourceKey: AuditSourceKey): string {
  const canonical = [
    sourceKey.producer,
    sourceKey.repository ?? null,
    sourceKey.issue ?? null,
    sourceKey.pullRequest ?? null,
    sourceKey.comment ?? null,
    sourceKey.review ?? null,
    sourceKey.attemptId ?? null,
    sourceKey.digest ?? null,
    sourceKey.revision ?? null,
  ];
  return createHash('sha256')
    .update(JSON.stringify([type, outcome, canonical]), 'utf8')
    .digest('hex');
}

interface EventFields {
  eventId: string;
  sequence: number;
  correlationId: string;
  actor: AuditActor;
  source: AuditSource;
  type: AuditEventType;
  outcome: AuditOutcome;
  reasonCode: AuditReasonCode;
  occurredAt: string;
  causationId?: string;
  repository?: string;
  issue?: number;
  pullRequest?: number;
  attemptId?: string;
  route?: string;
  stage?: string;
  revision?: string;
  workflowRevision?: string;
  policyDigest?: string;
  scope?: AuditScope;
  evidence?: AuditEvidence[];
}

// Both the write and the load path hand validated fields to this one builder; it copies every nested value so no caller keeps a reference into the event.
function buildEvent(fields: EventFields): AuditEvent {
  const event: AuditEvent = {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    eventId: fields.eventId,
    sequence: fields.sequence,
    correlationId: fields.correlationId,
    actor: fields.actor,
    source: fields.source,
    type: fields.type,
    outcome: fields.outcome,
    reasonCode: fields.reasonCode,
    occurredAt: fields.occurredAt,
  };
  if (fields.causationId !== undefined) event.causationId = fields.causationId;
  if (fields.repository !== undefined) event.repository = fields.repository;
  if (fields.issue !== undefined) event.issue = fields.issue;
  if (fields.pullRequest !== undefined) event.pullRequest = fields.pullRequest;
  if (fields.attemptId !== undefined) event.attemptId = fields.attemptId;
  if (fields.route !== undefined) event.route = fields.route;
  if (fields.stage !== undefined) event.stage = fields.stage;
  if (fields.revision !== undefined) event.revision = fields.revision;
  if (fields.workflowRevision !== undefined) event.workflowRevision = fields.workflowRevision;
  if (fields.policyDigest !== undefined) event.policyDigest = fields.policyDigest;
  if (fields.scope !== undefined) event.scope = copyScope(fields.scope);
  if (fields.evidence !== undefined) event.evidence = copyEvidence(fields.evidence);
  return event;
}

function projectFields(
  value: Record<string, unknown>,
): Omit<EventFields, 'eventId' | 'sequence' | 'occurredAt'> | null {
  const correlationId = value.correlationId;
  if (!isCorrelationId(correlationId)) return null;
  if (!isOneOf(AUDIT_ACTORS, value.actor)) return null;
  if (!isOneOf(AUDIT_SOURCES, value.source)) return null;
  if (!isOneOf(AUDIT_EVENT_TYPES, value.type)) return null;
  if (!isOneOf(AUDIT_OUTCOMES, value.outcome)) return null;
  if (!isOneOf(AUDIT_REASON_CODES, value.reasonCode)) return null;
  const causationId = optionalCausationId(value.causationId);
  if (causationId === null) return null;
  const repository = optionalRepository(value.repository);
  if (repository === null) return null;
  const issue = optionalPositiveInteger(value.issue);
  if (issue === null) return null;
  const pullRequest = optionalPositiveInteger(value.pullRequest);
  if (pullRequest === null) return null;
  const attemptId = optionalUuid(value.attemptId);
  if (attemptId === null) return null;
  const route = optionalToken(value.route);
  if (route === null) return null;
  const stage = optionalToken(value.stage);
  if (stage === null) return null;
  const revision = optionalSha(value.revision);
  if (revision === null) return null;
  const workflowRevision = optionalSha(value.workflowRevision);
  if (workflowRevision === null) return null;
  const policyDigest = optionalDigest(value.policyDigest);
  if (policyDigest === null) return null;
  const scope = decodeScope(value.scope);
  if (scope === null) return null;
  const evidence = decodeEvidence(value.evidence);
  if (evidence === null) return null;

  const fields: Omit<EventFields, 'eventId' | 'sequence' | 'occurredAt'> = {
    correlationId,
    actor: value.actor,
    source: value.source,
    type: value.type,
    outcome: value.outcome,
    reasonCode: value.reasonCode,
  };
  if (causationId !== undefined) fields.causationId = causationId;
  if (repository !== undefined) fields.repository = repository;
  if (issue !== undefined) fields.issue = issue;
  if (pullRequest !== undefined) fields.pullRequest = pullRequest;
  if (attemptId !== undefined) fields.attemptId = attemptId;
  if (route !== undefined) fields.route = route;
  if (stage !== undefined) fields.stage = stage;
  if (revision !== undefined) fields.revision = revision;
  if (workflowRevision !== undefined) fields.workflowRevision = workflowRevision;
  if (policyDigest !== undefined) fields.policyDigest = policyDigest;
  if (scope !== undefined) fields.scope = scope;
  if (evidence !== undefined) fields.evidence = evidence;
  return fields;
}

/** Project untrusted input into a fresh version-1 event, or null when any recognised field is invalid. */
export function projectAudit(input: unknown, sequence: number): AuditEvent | null {
  try {
    if (!isPlainObject(input)) return null;
    if (!isPositiveInteger(sequence)) return null;
    const sourceKey = decodeSourceKey(input.sourceKey);
    if (sourceKey === null) return null;
    const fields = projectFields(input);
    if (fields === null) return null;
    if (!isEpochMilliseconds(input.occurredAt)) return null;
    return buildEvent({
      ...fields,
      eventId: auditEventId(fields.type, fields.outcome, sourceKey),
      sequence,
      occurredAt: new Date(input.occurredAt).toISOString(),
    });
  } catch {
    return null;
  }
}

/** Decode a persisted row into a fresh version-1 event, dropping unknown properties and rejecting a persisted sourceKey. */
export function decodeAuditEvent(raw: unknown): AuditEvent | null {
  try {
    if (!isPlainObject(raw)) return null;
    if (Object.prototype.hasOwnProperty.call(raw, 'sourceKey')) return null;
    if (raw.schemaVersion !== AUDIT_SCHEMA_VERSION) return null;
    if (!isExactDigest(raw.eventId)) return null;
    if (!isPositiveInteger(raw.sequence)) return null;
    if (!isCanonicalUtc(raw.occurredAt)) return null;
    const fields = projectFields(raw);
    if (fields === null) return null;
    return buildEvent({
      ...fields,
      eventId: raw.eventId,
      sequence: raw.sequence,
      occurredAt: raw.occurredAt,
    });
  } catch {
    return null;
  }
}
