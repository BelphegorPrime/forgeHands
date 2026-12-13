export type DecisionProtocol = 'system-one' | 'openai-decisions';
type Option = { value: string; description: string };
type BaseQuestion = { name: string; instructions: string };
export type DecisionQuestion = BaseQuestion &
  (
    | { kind: 'boolean' }
    | { kind: 'choice'; options: readonly Option[] }
    | { kind: 'score'; levels: readonly { label: string; description: string }[] }
  );
export type DecisionAnswer =
  | { kind: 'boolean'; probability: number }
  | { kind: 'choice'; value: string; probabilities: readonly [string, number][]; confidence: number | null }
  | { kind: 'score'; value: number; probabilities: readonly [string, number][]; confidence: number | null }
  | { kind: 'refusal' };

export interface DecisionInput {
  /** Plain evidence, not provider-specific prompts, tools, URLs or overrides. */
  evidence: string;
  questions: readonly DecisionQuestion[];
}
export interface DecisionResult {
  protocol: DecisionProtocol;
  requestedModel: string;
  reportedModel: string | null;
  answers: Readonly<Record<string, DecisionAnswer>>;
}
export interface DecisionClient {
  evaluate(input: DecisionInput, signal?: AbortSignal): Promise<DecisionResult>;
}
export interface DecisionClientConfig {
  protocol: DecisionProtocol;
  /** Complete decision endpoint, supplied by trusted runtime configuration only. */
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
}
type RecordValue = Record<string, unknown>;
type Adapter = {
  encode: (input: DecisionInput, model: string) => unknown;
  answers: (body: RecordValue) => Map<string, RecordValue>;
  distribution: (raw: unknown) => [string, unknown][];
  boolean: { tag: string; field: string };
};

const invalid = (): never => {
  throw new Error('Invalid decision provider response');
};
const object = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : invalid();
const probability = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : invalid();

const adapters: Record<DecisionProtocol, Adapter> = {
  'system-one': {
    encode: ({ evidence, questions }, model) => ({
      model,
      state: evidence,
      questions: Object.fromEntries(
        questions.map((q) => [
          q.name,
          {
            instructions: q.instructions,
            type: q.kind === 'boolean' ? 'noul' : q.kind,
            ...(q.kind === 'choice'
              ? { criteria: Object.fromEntries(q.options.map((o) => [o.value, o.description])) }
              : {}),
            ...(q.kind === 'score' ? { criteria: q.levels.map((o) => o.label + ': ' + o.description) } : {}),
          },
        ]),
      ),
    }),
    answers: (body) => new Map(Object.entries(object(body.answers)).map(([key, answer]) => [key, object(answer)])),
    distribution: (raw) => Object.entries(object(raw)),
    boolean: { tag: 'noul', field: 'noul' },
  },
  'openai-decisions': {
    encode: ({ evidence, questions }, model) => ({
      model,
      input: evidence,
      questions: questions.map((q) => ({
        name: q.name,
        instructions: q.instructions,
        type: q.kind === 'boolean' ? 'predicate' : q.kind,
        ...(q.kind === 'choice' ? { choices: q.options } : {}),
        ...(q.kind === 'score' ? { levels: q.levels } : {}),
      })),
    }),
    answers: (body) => {
      if (!Array.isArray(body.answers)) return invalid();
      const named = new Map<string, RecordValue>();
      for (const raw of body.answers) {
        const answer = object(raw);
        if (typeof answer.name !== 'string' || named.has(answer.name)) return invalid();
        named.set(answer.name, answer);
      }
      return named;
    },
    distribution: (raw) => {
      if (!Array.isArray(raw)) return invalid();
      return raw.map((item) => {
        const { value, probability } = object(item);
        if (typeof value !== 'string' && !Number.isSafeInteger(value)) return invalid();
        return [String(value), probability];
      });
    },
    boolean: { tag: 'predicate', field: 'probability' },
  },
};

function validateInput(input: DecisionInput): void {
  if (
    typeof input.evidence !== 'string' ||
    !input.evidence.trim() ||
    input.questions.length < 1 ||
    input.questions.length > 32
  )
    throw new Error('Decision input needs text and 1–32 questions');
  const seen = new Set<string>();
  for (const q of input.questions) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(q.name) || seen.has(q.name) || !q.instructions.trim())
      throw new Error('Invalid or duplicate decision question');
    seen.add(q.name);
    if (q.kind === 'boolean') continue;
    if (q.kind !== 'choice' && q.kind !== 'score') throw new Error('Unsupported decision question');
    const names = q.kind === 'choice' ? q.options.map((o) => o.value) : q.levels.map((o) => o.label);
    const descriptions = q.kind === 'choice' ? q.options.map((o) => o.description) : q.levels.map((o) => o.description);
    if (
      names.length < 2 ||
      names.length > 10 ||
      new Set(names).size !== names.length ||
      names.some((n) => !n.trim() || n.length > 64) ||
      descriptions.some((n) => !n.trim())
    )
      throw new Error('Invalid decision options or score levels');
  }
}

function normalize(adapter: Adapter, q: DecisionQuestion, answer: RecordValue): DecisionAnswer {
  if (answer.type === 'refusal') return { kind: 'refusal' };
  if (q.kind === 'boolean') {
    if (answer.type !== adapter.boolean.tag) return invalid();
    return { kind: 'boolean', probability: probability(answer[adapter.boolean.field]) };
  }
  if (answer.type !== q.kind) return invalid();
  const values = q.kind === 'choice' ? q.options.map((o) => o.value) : q.levels.map((_, i) => String(i));
  const distribution = adapter.distribution(answer.probabilities);
  const byValue = new Map(distribution);
  if (byValue.size !== values.length || distribution.length !== values.length) return invalid();
  const probabilities = values.map((value): [string, number] => [value, probability(byValue.get(value))]);
  if (Math.abs(probabilities.reduce((sum, [, p]) => sum + p, 0) - 1) > 0.02) return invalid();
  const confidence = answer.confidence == null ? null : probability(answer.confidence);
  if (q.kind === 'choice') {
    if (typeof answer.choice !== 'string' || !byValue.has(answer.choice)) return invalid();
    return { kind: 'choice', value: answer.choice, probabilities, confidence };
  }
  if (
    typeof answer.score !== 'number' ||
    !Number.isFinite(answer.score) ||
    answer.score < 0 ||
    answer.score > values.length - 1
  )
    return invalid();
  return { kind: 'score', value: answer.score, probabilities, confidence };
}

const MAX_REQUEST = 64 * 1024;
const MAX_RESPONSE = 128 * 1024;
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return invalid();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > MAX_RESPONSE) {
        await reader.cancel();
        return invalid();
      }
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } finally {
    reader.releaseLock();
  }
}

/** Protocol selection belongs at composition time; instantiation performs no I/O. */
export function createDecisionClient(config: DecisionClientConfig, request: typeof fetch = fetch): DecisionClient {
  const { protocol, model, apiKey, timeoutMs = 10_000 } = config;
  if (!Object.hasOwn(adapters, protocol)) throw new Error('Unsupported decision API protocol');
  const adapter = adapters[protocol];
  const endpoint = new URL(config.endpoint);
  const localHttp = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (
    (!localHttp && endpoint.protocol !== 'https:') ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Decision endpoint must be HTTPS (or local loopback), without credentials, query or fragment');
  if (!model.trim() || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    throw new Error('Invalid decision model or timeout');
  return {
    async evaluate(input, signal) {
      input = structuredClone(input);
      validateInput(input);
      const body = JSON.stringify(adapter.encode(input, model));
      if (Buffer.byteLength(body) > MAX_REQUEST) throw new Error('Decision request too large');
      const deadline = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await request(endpoint.href, {
          method: 'POST',
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}) },
          body,
        });
      } catch {
        throw new Error('Decision provider request failed');
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error('Decision provider HTTP ' + response.status);
      }
      let payload: RecordValue;
      try {
        payload = object(await readJson(response));
      } catch {
        return invalid();
      }
      const raw = adapter.answers(payload);
      if (raw.size !== input.questions.length) return invalid();
      const answers = Object.fromEntries(
        input.questions.map((q) => [q.name, normalize(adapter, q, raw.get(q.name) ?? invalid())]),
      );
      return {
        protocol,
        requestedModel: model,
        reportedModel: typeof payload.model === 'string' ? payload.model : null,
        answers,
      };
    },
  };
}
