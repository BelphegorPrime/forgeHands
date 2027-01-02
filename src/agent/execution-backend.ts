import type { Json } from '../types.ts';

// The port orchestration uses to run agents, in ForgeHands' own terms. A transport failure (no answer, a timeout) is thrown, as it was before
// the port existed, so that each caller keeps its own handling of an ambiguous call. An answer over HTTP comes back as an outcome, so a caller
// reads its status without knowing the backend's wire format.
type ExecutionFailure = 'rejected' | 'missing' | 'malformed';

export type ExecutionOutcome<T> = { ok: true; value: T } | { ok: false; failure: ExecutionFailure; httpStatus: number };

// The run state and the labels of a conversation. `status` is the backend's own name for the state (execution_status, else status); it is
// undefined when the backend names none.
export interface ConversationSnapshot {
  status: string | undefined;
  tags: unknown;
}

interface EventSearch {
  limit: number;
  order: 'TIMESTAMP' | 'TIMESTAMP_DESC';
}

// `repository` names whose dry run applies to a write: a write of a dry run is logged and not sent.
export interface ExecutionBackend {
  // A conversation id is returned only when the backend gives a non-empty string; any other answer is 'malformed'.
  start(body: Json, repository: string, traceparent?: string): Promise<ExecutionOutcome<{ id: string }>>;
  read(conversation: string): Promise<ExecutionOutcome<ConversationSnapshot>>;
  sendMessage(
    conversation: string,
    text: string,
    repository: string,
    timeoutMs?: number,
  ): Promise<ExecutionOutcome<void>>;
  // The raw page of events; the caller reads the fields it needs.
  searchEvents(conversation: string, search: EventSearch, repository: string): Promise<ExecutionOutcome<Json>>;
  // Optional capabilities: a backend that lacks one leaves the method out, and the caller refuses the step.
  countActions?(conversation: string, repository: string): Promise<ExecutionOutcome<Json>>;
  setTags?(conversation: string, tags: Record<string, unknown>, repository: string): Promise<ExecutionOutcome<void>>;
  delete?(conversation: string, repository: string): Promise<ExecutionOutcome<void>>;
}
