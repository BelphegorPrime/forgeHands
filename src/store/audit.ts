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
  /** Hash of the record before this one in the chain; absent on records written before chaining. */
  chainPrevious?: string;
  /** SHA-256 over this record and its `chainPrevious`; absent on records written before chaining. */
  chainHash?: string;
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
  /** The hash of the newest chained record ever committed; kept across retention so a truncated tail is visible. */
  chainHead?: string;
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
  chainPrevious?: string;
  chainHash?: string;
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
  if (fields.chainPrevious !== undefined) event.chainPrevious = fields.chainPrevious;
  if (fields.chainHash !== undefined) event.chainHash = fields.chainHash;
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

/** A chain link is both fields or neither: undefined for a record written before chaining, null when either is malformed or only one is present. */
function decodeChainLink(
  raw: Record<string, unknown>,
): { chainPrevious: string; chainHash: string } | null | undefined {
  if (raw.chainPrevious === undefined && raw.chainHash === undefined) return undefined;
  if (!isExactDigest(raw.chainPrevious) || !isExactDigest(raw.chainHash)) return null;
  return { chainPrevious: raw.chainPrevious, chainHash: raw.chainHash };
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
    const link = decodeChainLink(raw);
    if (link === null) return null;
    const fields = projectFields(raw);
    if (fields === null) return null;
    return buildEvent({
      ...fields,
      eventId: raw.eventId,
      sequence: raw.sequence,
      occurredAt: raw.occurredAt,
      ...link,
    });
  } catch {
    return null;
  }
}

export const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const AUDIT_MAX_EVENTS = 10_000;
export const AUDIT_MAX_BYTES = 8 * 1024 * 1024;
export const AUDIT_MAX_GAPS = 256;

const DERIVED_GAP_KINDS: readonly AuditGapKind[] = ['missing_sequence', 'unpaired_intent'];
const EXTERNAL_SOURCES: readonly AuditSource[] = ['forgejo', 'openhands'];

function copyGap(gap: AuditGap): AuditGap {
  const copy: AuditGap = { kind: gap.kind };
  if (gap.sequence !== undefined) copy.sequence = gap.sequence;
  if (gap.time !== undefined) copy.time = gap.time;
  if (gap.repository !== undefined) copy.repository = gap.repository;
  if (gap.issue !== undefined) copy.issue = gap.issue;
  if (gap.pullRequest !== undefined) copy.pullRequest = gap.pullRequest;
  if (gap.correlationId !== undefined) copy.correlationId = gap.correlationId;
  return copy;
}

function safeSequence(value: unknown): number | undefined {
  return isPositiveInteger(value) ? value : undefined;
}

// The cap is on the serialized `audit` value, so it counts the whole object and real UTF-8 bytes rather than an estimate.
function auditBytes(
  events: AuditEvent[],
  gaps: AuditGap[],
  retainedFromSequence: number,
  highWaterSequence: number,
): number {
  return Buffer.byteLength(JSON.stringify({ events, gaps, retainedFromSequence, highWaterSequence }), 'utf8');
}

/**
 * Keep only the newest audit evidence: records older than 30 days, then whole sequences until the count and serialized
 * byte caps fit. High water never moves back, so a rotated prefix can never renumber later records.
 */
export function retainAudit(snapshot: AuditSnapshot, now: number): AuditSnapshot {
  let highWater =
    Number.isSafeInteger(snapshot.highWaterSequence) && snapshot.highWaterSequence >= 0
      ? snapshot.highWaterSequence
      : 0;
  // Anything the snapshot ever held still raises the high water, even when the record that held it is about to rotate out.
  for (const event of snapshot.events)
    if (isPositiveInteger(event.sequence)) highWater = Math.max(highWater, event.sequence);
  for (const gap of snapshot.gaps) {
    const sequence = safeSequence(gap.sequence);
    if (sequence !== undefined) highWater = Math.max(highWater, sequence);
  }
  let events = snapshot.events.slice();
  let gaps = snapshot.gaps.map(copyGap);

  const cutoff = now - AUDIT_RETENTION_MS;
  let firstKept = 0;
  for (let index = 0; index < events.length; index += 1) {
    const occurredAt = Date.parse(events[index].occurredAt);
    if (Number.isFinite(occurredAt) && occurredAt < cutoff) firstKept = index + 1;
  }
  events = events.slice(firstKept);
  if (events.length > AUDIT_MAX_EVENTS) events = events.slice(events.length - AUDIT_MAX_EVENTS);
  if (gaps.length > AUDIT_MAX_GAPS) gaps = gaps.slice(gaps.length - AUDIT_MAX_GAPS);

  for (const event of events) highWater = Math.max(highWater, event.sequence);
  for (const gap of gaps) if (gap.sequence !== undefined) highWater = Math.max(highWater, gap.sequence);

  const low = (kept: AuditEvent[]): number => (kept.length > 0 ? kept[0].sequence : highWater + 1);

  // Decide the event prefix against an empty gap list first, so small but useful gap markers never cost a recent event;
  // only when the events alone exceed the cap does the prefix shrink further.
  if (auditBytes(events, [], low(events), highWater) > AUDIT_MAX_BYTES) {
    // Dropping more records can only shrink the value, so find the smallest prefix that fits instead of copying per record.
    const fits = (drop: number): boolean => {
      const kept = events.slice(drop);
      return auditBytes(kept, [], low(kept), highWater) <= AUDIT_MAX_BYTES;
    };
    if (!fits(events.length)) {
      events = [];
    } else {
      let begin = 0;
      let end = events.length;
      while (begin < end) {
        const middle = Math.floor((begin + end) / 2);
        if (fits(middle)) end = middle;
        else begin = middle + 1;
      }
      events = events.slice(begin);
    }
  }

  if (auditBytes(events, gaps, low(events), highWater) > AUDIT_MAX_BYTES) {
    // Keep the newest gap metadata that still fits with the retained events.
    const fits = (drop: number): boolean =>
      auditBytes(events, gaps.slice(drop), low(events), highWater) <= AUDIT_MAX_BYTES;
    let begin = 0;
    let end = gaps.length;
    while (begin < end) {
      const middle = Math.floor((begin + end) / 2);
      if (fits(middle)) end = middle;
      else begin = middle + 1;
    }
    gaps = gaps.slice(begin);
  }

  return {
    events,
    gaps,
    retainedFromSequence: low(events),
    highWaterSequence: highWater,
  };
}

function resolutionKey(causationId: string, type: AuditEventType, correlationId: string): string {
  return causationId + '\u0000' + type + '\u0000' + correlationId;
}

/**
 * Rebuild the markers that can be derived from retained evidence: forged sequence holes, dropped rows and external
 * intents that never received a matching accepted or rejected outcome. Derived markers are discarded first, so a
 * restart or retry cannot multiply them and a later durable resolution clears them.
 */
export function reconcileAudit(snapshot: AuditSnapshot): AuditSnapshot {
  const events: AuditEvent[] = [];
  const eventIds = new Set<string>();
  const gaps: AuditGap[] = [];
  for (const gap of snapshot.gaps) {
    if (DERIVED_GAP_KINDS.includes(gap.kind)) continue;
    gaps.push(copyGap(gap));
  }

  let lastSequence = 0;
  for (const event of snapshot.events) {
    // A duplicate identity or a row that moves backwards is corrupt evidence; keep the first copy and mark the sequence.
    if (eventIds.has(event.eventId) || (events.length > 0 && event.sequence <= lastSequence)) {
      gaps.push({ kind: 'corrupt_record', sequence: event.sequence });
      continue;
    }
    eventIds.add(event.eventId);
    events.push(event);
    lastSequence = event.sequence;
  }

  let highWater =
    Number.isSafeInteger(snapshot.highWaterSequence) && snapshot.highWaterSequence >= 0
      ? snapshot.highWaterSequence
      : 0;
  // A dropped corrupt row still occupied its validated sequence, so the next write must not reuse that number.
  for (const event of snapshot.events)
    if (isPositiveInteger(event.sequence)) highWater = Math.max(highWater, event.sequence);
  for (const gap of snapshot.gaps) {
    const sequence = safeSequence(gap.sequence);
    if (sequence !== undefined) highWater = Math.max(highWater, sequence);
  }
  const retainedFromSequence = events.length > 0 ? events[0].sequence : highWater + 1;

  const occupied = new Set<number>();
  for (const event of events) occupied.add(event.sequence);
  for (const gap of gaps) {
    const sequence = safeSequence(gap.sequence);
    if (sequence !== undefined && sequence >= retainedFromSequence && sequence <= highWater) occupied.add(sequence);
  }
  const known = [...occupied].sort((left, right) => left - right);
  let expected = retainedFromSequence;
  for (const sequence of known) {
    if (sequence < expected) continue;
    if (sequence > expected) gaps.push({ kind: 'missing_sequence', sequence: expected });
    expected = sequence + 1;
    if (expected > highWater) break;
  }
  if (expected <= highWater) gaps.push({ kind: 'missing_sequence', sequence: expected });

  const resolutions = new Map<string, number[]>();
  for (const event of events) {
    if ((event.outcome !== 'accepted' && event.outcome !== 'rejected') || event.causationId === undefined) continue;
    const key = resolutionKey(event.causationId, event.type, event.correlationId);
    const sequences = resolutions.get(key);
    if (sequences) sequences.push(event.sequence);
    else resolutions.set(key, [event.sequence]);
  }
  for (const event of events) {
    if (event.outcome !== 'intent' || !EXTERNAL_SOURCES.includes(event.source)) continue;
    const sequences = resolutions.get(resolutionKey(event.eventId, event.type, event.correlationId));
    // An unknown or mismatched outcome does not resolve the intent, so only a later accepted or rejected event counts.
    if (sequences?.some((sequence) => sequence > event.sequence)) continue;
    const gap: AuditGap = { kind: 'unpaired_intent', sequence: event.sequence, time: event.occurredAt };
    if (event.repository !== undefined) gap.repository = event.repository;
    if (event.issue !== undefined) gap.issue = event.issue;
    if (event.pullRequest !== undefined) gap.pullRequest = event.pullRequest;
    gap.correlationId = event.correlationId;
    gaps.push(gap);
  }

  const bounded = gaps.length > AUDIT_MAX_GAPS ? gaps.slice(gaps.length - AUDIT_MAX_GAPS) : gaps;
  return {
    events,
    gaps: bounded,
    retainedFromSequence,
    highWaterSequence: highWater,
  };
}
