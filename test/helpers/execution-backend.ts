// An in-memory execution backend for the contract tests. It answers like the port says a backend answers: a refusal is an outcome, a lost
// answer is a throw. Each operation takes the next scripted behaviour, so a test can make a start ambiguous or a read rate limited.
import type { ConversationSnapshot, ExecutionBackend, ExecutionOutcome } from '#src/agent/execution-backend.js';

export type Behaviour = 'ok' | 'refused' | 'rate_limited' | 'missing' | 'timeout' | 'malformed' | 'lost';

export class FakeExecutionBackend implements ExecutionBackend {
  conversations = new Map<string, ConversationSnapshot>();
  calls: { op: string; args: unknown[] }[] = [];
  private scripted = new Map<string, Behaviour[]>();
  private created = 0;

  // Optional capabilities the fake leaves out; the port then has no such method.
  constructor(omit: string[] = []) {
    for (const name of omit) Object.defineProperty(this, name, { value: undefined });
  }

  next(op: string, behaviour: Behaviour): void {
    this.scripted.set(op, [...(this.scripted.get(op) ?? []), behaviour]);
  }

  private behave(op: string): Behaviour {
    return this.scripted.get(op)?.shift() ?? 'ok';
  }

  private refuse<T>(behaviour: Behaviour): ExecutionOutcome<T> {
    if (behaviour === 'missing') return { ok: false, failure: 'missing', httpStatus: 404 };
    if (behaviour === 'rate_limited') return { ok: false, failure: 'rejected', httpStatus: 429 };
    return { ok: false, failure: 'rejected', httpStatus: 409 };
  }

  // A start is never 'missing': a 404 on the collection is a refusal.
  private refuseStart(behaviour: Behaviour): ExecutionOutcome<{ id: string }> {
    const outcome = this.refuse<{ id: string }>(behaviour);
    return outcome.ok || outcome.failure !== 'missing' ? outcome : { ok: false, failure: 'rejected', httpStatus: 404 };
  }

  private lost(behaviour: Behaviour): void {
    if (behaviour === 'timeout' || behaviour === 'lost') throw new Error('request timed out');
  }

  async start(body: unknown, repository: string, traceparent?: string): Promise<ExecutionOutcome<{ id: string }>> {
    this.calls.push({ op: 'start', args: [body, repository, traceparent] });
    const behaviour = this.behave('start');
    if (behaviour === 'lost') {
      // The backend created the conversation, but the answer never arrived.
      this.conversations.set('conv-' + ++this.created, { status: 'queued', tags: undefined });
      this.lost(behaviour);
    }
    this.lost(behaviour);
    if (behaviour === 'malformed') return { ok: false, failure: 'malformed', httpStatus: 200 };
    if (behaviour !== 'ok') return this.refuseStart(behaviour);
    const id = 'conv-' + ++this.created;
    this.conversations.set(id, { status: 'queued', tags: undefined });
    return { ok: true, value: { id } };
  }

  async read(conversation: string): Promise<ExecutionOutcome<ConversationSnapshot>> {
    this.calls.push({ op: 'read', args: [conversation] });
    const behaviour = this.behave('read');
    this.lost(behaviour);
    const snapshot = this.conversations.get(conversation);
    if (behaviour !== 'ok' || !snapshot) return this.refuse(behaviour === 'ok' ? 'missing' : behaviour);
    return { ok: true, value: snapshot };
  }

  async sendMessage(
    conversation: string,
    text: string,
    repository: string,
    timeoutMs?: number,
  ): Promise<ExecutionOutcome<void>> {
    this.calls.push({ op: 'sendMessage', args: [conversation, text, repository, timeoutMs] });
    const behaviour = this.behave('sendMessage');
    this.lost(behaviour);
    return behaviour === 'ok' ? { ok: true, value: undefined } : this.refuse(behaviour);
  }

  async searchEvents(
    conversation: string,
    search: { limit: number; order: 'TIMESTAMP' | 'TIMESTAMP_DESC' },
    repository: string,
  ): Promise<ExecutionOutcome<unknown>> {
    this.calls.push({ op: 'searchEvents', args: [conversation, search, repository] });
    const behaviour = this.behave('searchEvents');
    this.lost(behaviour);
    return behaviour === 'ok' ? { ok: true, value: { items: [{ kind: 'MessageEvent' }] } } : this.refuse(behaviour);
  }

  async countActions(conversation: string, repository: string): Promise<ExecutionOutcome<unknown>> {
    this.calls.push({ op: 'countActions', args: [conversation, repository] });
    const behaviour = this.behave('countActions');
    this.lost(behaviour);
    return behaviour === 'ok' ? { ok: true, value: 7 } : this.refuse(behaviour);
  }

  async setTags(
    conversation: string,
    tags: Record<string, unknown>,
    repository: string,
  ): Promise<ExecutionOutcome<void>> {
    this.calls.push({ op: 'setTags', args: [conversation, tags, repository] });
    const behaviour = this.behave('setTags');
    this.lost(behaviour);
    return behaviour === 'ok' ? { ok: true, value: undefined } : this.refuse(behaviour);
  }

  async delete(conversation: string, repository: string): Promise<ExecutionOutcome<void>> {
    this.calls.push({ op: 'delete', args: [conversation, repository] });
    const behaviour = this.behave('delete');
    this.lost(behaviour);
    if (behaviour !== 'ok') return this.refuse(behaviour);
    this.conversations.delete(conversation);
    return { ok: true, value: undefined };
  }
}
