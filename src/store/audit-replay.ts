// Reconstruct the observed ticket state from retained audit evidence, without side effects.
//
// Projection is deterministic: events are ordered by sequence, the event boundary is inclusive,
// timestamp filters keep UTC order with sequence order for ties, and intents/refusals/unknown
// outcomes are never promoted to success. Missing or pruned evidence stays explicit; nothing is
// restored or reconciled against live systems.
import type { AuditEvent, AuditGap, AuditOutcome, AuditSnapshot } from './audit.ts';

export interface AuditReplaySelector {
  repository: string;
  issue: number;
  asOfEventId?: string;
  asOf?: string;
}

/** Reconstructed observed ticket state at the replay boundary. */
export interface TicketState {
  repository: string;
  issue: number;
  asOfSequence: number;
  asOfTime?: string;
  status: 'open' | 'claimed' | 'resumed' | 'resolved';
  holdActive: boolean;
  lastRoute?: string;
  lastDispatch?: string;
  lastReview?: { outcome: AuditOutcome; time: string };
  lastResolution?: { outcome: AuditOutcome; time: string };
  merged: boolean;
  reverted: boolean;
}

/** What the retained evidence can and cannot tell about the ticket. */
export interface Completeness {
  retainedFromSequence: number;
  highWaterSequence: number;
  boundarySequence?: number;
  /** Events before `retainedFromSequence` were pruned and cannot be observed. */
  missingPrefix: boolean;
  /** The boundary cut off events that exist beyond it. */
  truncated: boolean;
}

/** An external result that cannot be reconstructed from retained evidence alone. */
export interface NonReplayable {
  kind: 'corrupt_record' | 'unreconstructible_external' | 'unlinked_pr';
  sequence?: number;
  time?: string;
  correlationId?: string;
}

export interface AuditReplay {
  kind: 'replay';
  state: TicketState;
  events: AuditEvent[];
  completeness: Completeness;
  gaps: AuditGap[];
  nonReplayable: NonReplayable[];
}

export interface AuditNotFound {
  kind: 'not_found';
  repository: string;
  issue: number;
  boundary?: string;
}

export type AuditReplayResult = AuditReplay | AuditNotFound;

const EXTERNAL_SOURCES: readonly ('forgejo' | 'openhands' | 'forgehands')[] = ['forgejo', 'openhands'];

const RESOLVED_OUTCOMES: readonly AuditOutcome[] = ['accepted', 'rejected'];

// Only an observed or accepted outcome may advance the state; an intent, a refusal or an unknown result may not.
function isPositive(outcome: AuditOutcome): boolean {
  return outcome === 'observed' || outcome === 'accepted';
}

function copyEvent(event: AuditEvent): AuditEvent {
  const copy: AuditEvent = {
    schemaVersion: event.schemaVersion,
    eventId: event.eventId,
    sequence: event.sequence,
    correlationId: event.correlationId,
    actor: event.actor,
    source: event.source,
    type: event.type,
    outcome: event.outcome,
    reasonCode: event.reasonCode,
    occurredAt: event.occurredAt,
  };
  if (event.causationId !== undefined) copy.causationId = event.causationId;
  if (event.repository !== undefined) copy.repository = event.repository;
  if (event.issue !== undefined) copy.issue = event.issue;
  if (event.pullRequest !== undefined) copy.pullRequest = event.pullRequest;
  if (event.attemptId !== undefined) copy.attemptId = event.attemptId;
  if (event.route !== undefined) copy.route = event.route;
  if (event.stage !== undefined) copy.stage = event.stage;
  if (event.revision !== undefined) copy.revision = event.revision;
  if (event.workflowRevision !== undefined) copy.workflowRevision = event.workflowRevision;
  if (event.policyDigest !== undefined) copy.policyDigest = event.policyDigest;
  if (event.scope !== undefined) copy.scope = { ...event.scope };
  if (event.evidence !== undefined) copy.evidence = event.evidence.map((item) => ({ ...item }));
  return copy;
}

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

function eventRepository(event: AuditEvent): string | undefined {
  if (event.repository !== undefined) return event.repository;
  return event.scope !== undefined && event.scope.kind !== 'global' && event.scope.kind !== 'route'
    ? event.scope.repository
    : undefined;
}

function eventIssue(event: AuditEvent): number | undefined {
  if (event.issue !== undefined) return event.issue;
  return event.scope?.kind === 'ticket' ? event.scope.issue : undefined;
}

function matchesTicket(event: AuditEvent, repository: string, issue: number): boolean {
  return eventRepository(event) === repository && eventIssue(event) === issue;
}

const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Accept only a canonical Z timestamp that round-trips, so text of another shape cannot become a boundary.
function parseAsOf(value: string | undefined): number | undefined {
  if (value === undefined || !CANONICAL_UTC.test(value)) return undefined;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return undefined;
  return new Date(milliseconds).toISOString() === value ? milliseconds : undefined;
}

function eventTimeMillis(event: AuditEvent): number {
  return Date.parse(event.occurredAt);
}

function initialState(repository: string, issue: number): TicketState {
  return {
    repository,
    issue,
    asOfSequence: 0,
    holdActive: false,
    merged: false,
    reverted: false,
    status: 'open',
  };
}

function applyEvent(state: TicketState, event: AuditEvent): TicketState {
  const next: TicketState = { ...state };
  next.asOfSequence = event.sequence;
  next.asOfTime = event.occurredAt;

  switch (event.type) {
    case 'issue':
      if (isPositive(event.outcome)) next.status = 'open';
      break;
    case 'route':
      if (isPositive(event.outcome) && event.route !== undefined) next.lastRoute = event.route;
      break;
    case 'dispatch':
      if (isPositive(event.outcome)) {
        if (event.route !== undefined) next.lastDispatch = event.route;
        next.status = 'claimed';
      }
      break;
    case 'retry':
      if (isPositive(event.outcome)) next.status = 'resumed';
      break;
    case 'review':
      if (RESOLVED_OUTCOMES.includes(event.outcome)) {
        next.lastReview = { outcome: event.outcome, time: event.occurredAt };
      }
      break;
    case 'hold':
      if (event.outcome === 'accepted') next.holdActive = true;
      else if (event.outcome === 'rejected') next.holdActive = false;
      break;
    case 'resolution':
      if (RESOLVED_OUTCOMES.includes(event.outcome)) {
        next.lastResolution = { outcome: event.outcome, time: event.occurredAt };
        // A refused resolution is recorded but does not claim the ticket is resolved.
        if (event.outcome === 'accepted') next.status = 'resolved';
      }
      break;
    case 'merge':
      if (isPositive(event.outcome)) {
        next.merged = true;
        next.status = 'resolved';
      }
      break;
    case 'revert':
      if (isPositive(event.outcome)) {
        next.reverted = true;
        next.status = 'resumed';
      }
      break;
    case 'state':
    case 'control':
      break;
  }
  return next;
}

interface Boundary {
  /** True when the caller asked for a cutoff, even when no recorded event satisfies it (sequence 0). */
  bounded: boolean;
  boundarySequence: number;
  found: boolean;
}

function findBoundary(events: AuditEvent[], selector: AuditReplaySelector): Boundary {
  if (selector.asOfEventId !== undefined) {
    const event = events.find((e) => e.eventId === selector.asOfEventId);
    if (event === undefined) return { bounded: true, boundarySequence: 0, found: false };
    return { bounded: true, boundarySequence: event.sequence, found: true };
  }
  if (selector.asOf !== undefined) {
    const limit = parseAsOf(selector.asOf);
    if (limit === undefined) return { bounded: true, boundarySequence: 0, found: false };
    // Sequence order wins: the boundary is the highest sequence recorded at or before the timestamp.
    let last = 0;
    for (const event of events) {
      if (eventTimeMillis(event) <= limit) last = event.sequence;
    }
    return { bounded: true, boundarySequence: last, found: true };
  }
  return { bounded: false, boundarySequence: 0, found: true };
}

/** Project retained audit evidence for one ticket up to an inclusive event or UTC boundary. */
export function projectAudit(
  snapshot: AuditSnapshot,
  selector: AuditReplaySelector,
): AuditReplayResult {
  const { repository, issue } = selector;
  const retainedFromSequence =
    Number.isSafeInteger(snapshot.retainedFromSequence) && snapshot.retainedFromSequence > 0
      ? snapshot.retainedFromSequence
      : 1;

  // Events for this ticket, in sequence order (ties keep input order). Records below the retained
  // window were pruned, so they are not evidence even if a caller passes an inconsistent snapshot.
  const ticketEvents = snapshot.events
    .filter((event) => matchesTicket(event, repository, issue) && event.sequence >= retainedFromSequence)
    .sort((a, b) => a.sequence - b.sequence || eventTimeMillis(a) - eventTimeMillis(b));

  if (ticketEvents.length === 0) {
    return { kind: 'not_found', repository, issue, boundary: selector.asOfEventId ?? selector.asOf };
  }

  const { bounded, boundarySequence, found } = findBoundary(ticketEvents, selector);
  if (!found) {
    return { kind: 'not_found', repository, issue, boundary: selector.asOfEventId ?? selector.asOf };
  }

  // Inclusive boundary: events up to and including boundarySequence.
  const events: AuditEvent[] = [];
  for (const event of ticketEvents) {
    if (!bounded || event.sequence <= boundarySequence) events.push(copyEvent(event));
  }

  // Reconstruct observed state by replaying events in order.
  let state = initialState(repository, issue);
  for (const event of events) state = applyEvent(state, event);
  if (events.length > 0) {
    state.asOfSequence = events[events.length - 1].sequence;
    state.asOfTime = events[events.length - 1].occurredAt;
  } else {
    state.asOfSequence = 0;
    state.asOfTime = undefined;
  }

  // Completeness from the retained snapshot window. A pruned prefix means earlier evidence that
  // might have named this ticket cannot be observed.
  const highWaterSequence =
    Number.isSafeInteger(snapshot.highWaterSequence) && snapshot.highWaterSequence >= 0
      ? snapshot.highWaterSequence
      : ticketEvents[ticketEvents.length - 1].sequence;
  const missingPrefix = retainedFromSequence > 1;
  const truncated = bounded && ticketEvents.some((event) => event.sequence > boundarySequence);

  // Gaps within the replayed window and ticket scope, conservative (carried, not derived).
  const gaps: AuditGap[] = [];
  for (const gap of snapshot.gaps) {
    if (bounded && gap.sequence !== undefined && gap.sequence > boundarySequence) continue;
    if (gap.repository !== undefined && gap.repository !== repository) continue;
    if (gap.issue !== undefined && gap.issue !== issue) continue;
    gaps.push(copyGap(gap));
  }

  // Non-replayable evidence: corrupt records and external results that never resolved.
  const nonReplayable: NonReplayable[] = [];
  for (const gap of gaps) {
    if (gap.kind === 'corrupt_record') {
      nonReplayable.push({
        kind: 'corrupt_record',
        sequence: gap.sequence,
        time: gap.time,
        correlationId: gap.correlationId,
      });
    }
  }
  for (const event of events) {
    if (
      EXTERNAL_SOURCES.includes(event.source) &&
      event.outcome === 'unknown' &&
      !nonReplayable.some((n) => n.sequence === event.sequence && n.kind === 'unreconstructible_external')
    ) {
      nonReplayable.push({
        kind: 'unreconstructible_external',
        sequence: event.sequence,
        time: event.occurredAt,
        correlationId: event.correlationId,
      });
    }
  }
  // Unlinked pull request evidence: a recorded PR reference in this repository that cannot be tied
  // to an issue of this ticket (an absent link stays explicit rather than being guessed).
  for (const event of snapshot.events) {
    if (event.pullRequest === undefined) continue;
    if (bounded && event.sequence > boundarySequence) continue;
    const eventRepo = eventRepository(event);
    const eventTicket = eventIssue(event);
    if (eventRepo !== undefined && eventRepo !== repository) continue;
    if (eventRepo === repository && eventTicket !== undefined && eventTicket !== issue) continue;
    if (eventRepo === repository && eventTicket === issue) continue;
    nonReplayable.push({
      kind: 'unlinked_pr',
      sequence: event.sequence,
      time: event.occurredAt,
      correlationId: event.correlationId,
    });
  }

  return {
    kind: 'replay',
    state,
    events,
    completeness: {
      retainedFromSequence,
      highWaterSequence,
      boundarySequence: bounded ? boundarySequence : undefined,
      missingPrefix,
      truncated,
    },
    gaps,
    nonReplayable,
  };
}
