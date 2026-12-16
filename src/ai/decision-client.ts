import { z } from 'zod';
import { type DecodeIssue, type Decoder, decodeAt, decodeWith } from '../utils/decoder.ts';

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

/** The fields the client reads from a provider response; anything else in it is ignored. */
export interface DecodedDecisionResponse {
  reportedModel: string | null;
  answers: Readonly<Record<string, DecisionAnswer>>;
}

// One message for every rejected response, so no part of the response reaches the error.
const REJECTED = 'Invalid decision provider response';

type Entries = [string, unknown][];
type Path = readonly (string | number)[];
type Adapter = {
  encode: (input: DecisionInput, model: string) => unknown;
  /** Checks the answer container and maps each question name to the path of its answer. */
  locate: (questions: readonly DecisionQuestion[]) => Decoder<Map<string, Path>>;
  /** Reads one answer's distribution as name/probability entries, in the provider's order. */
  distribution: z.ZodType<Entries>;
  boolean: { tag: string; field: string };
};

// Zod rejects NaN and Infinity, and a JSON number such as 1e400 parses to Infinity, so it is refused too.
const probability = z.number().min(0).max(1);
const confidence = probability.nullish().transform((value) => value ?? null);
const unexpected = () => ({
  code: 'custom' as const,
  message: 'unexpected_value',
  params: { decode: 'unexpected_value' as const },
});

/** Entries whose keys are exactly the question's values, each once, with probabilities that sum to 1. */
function distributionOf(values: readonly string[]) {
  return z
    .array(z.tuple([z.string(), probability]))
    .superRefine((entries, ctx) => {
      const byValue = new Map(entries);
      if (entries.length !== values.length || byValue.size !== values.length || !values.every((v) => byValue.has(v)))
        ctx.addIssue(unexpected());
      else if (Math.abs(values.reduce((sum, v) => sum + (byValue.get(v) ?? 0), 0) - 1) > 0.02)
        ctx.addIssue(unexpected());
    })
    .transform((entries): [string, number][] => {
      const byValue = new Map(entries);
      return values.map((v) => [v, byValue.get(v) ?? 0]);
    });
}

/** A system-one answer is a record keyed by value; its entries are checked against the question. */
const recordEntries = z.looseObject({}).transform((record): Entries => Object.entries(record));
/** An OpenAI Decisions distribution is an array of rows; a value is a string or a safe integer. */
const rowEntries = z
  .array(z.looseObject({ value: z.union([z.string(), z.int()]), probability: z.unknown() }))
  .transform((rows): Entries => rows.map((row) => [String(row.value), row.probability]));

function answerDecoder(adapter: Adapter, q: DecisionQuestion): Decoder<DecisionAnswer> {
  const refusal = decodeWith(z.looseObject({ type: z.literal('refusal') }));
  const typed = typedAnswer(adapter, q);
  return (input) => (refusal(input).ok ? { ok: true, value: { kind: 'refusal' } } : typed(input));
}

function typedAnswer(adapter: Adapter, q: DecisionQuestion): Decoder<DecisionAnswer> {
  if (q.kind === 'boolean') {
    const { tag, field } = adapter.boolean;
    return decodeWith(
      z
        .looseObject({ type: z.literal(tag), [field]: probability })
        .transform((answer): DecisionAnswer => ({ kind: 'boolean', probability: answer[field] as number })),
    );
  }
  if (q.kind === 'choice') {
    const values = q.options.map((o) => o.value);
    return decodeWith(
      z
        .looseObject({
          type: z.literal('choice'),
          choice: z.string().superRefine((choice, ctx) => {
            if (!values.includes(choice)) ctx.addIssue(unexpected());
          }),
          confidence,
          probabilities: adapter.distribution.pipe(distributionOf(values)),
        })
        .transform(
          (answer): DecisionAnswer => ({
            kind: 'choice',
            value: answer.choice,
            probabilities: answer.probabilities,
            confidence: answer.confidence,
          }),
        ),
    );
  }
  const values = q.levels.map((_, i) => String(i));
  return decodeWith(
    z
      .looseObject({
        type: z.literal('score'),
        score: z
          .number()
          .min(0)
          .max(values.length - 1),
        confidence,
        probabilities: adapter.distribution.pipe(distributionOf(values)),
      })
      .transform(
        (answer): DecisionAnswer => ({
          kind: 'score',
          value: answer.score,
          probabilities: answer.probabilities,
          confidence: answer.confidence,
        }),
      ),
  );
}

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
    locate: (questions) =>
      decodeWith(
        z
          .looseObject({
            // Exactly one answer per requested question; a missing or extra name fails the whole response.
            answers: z.looseObject({}).superRefine((answers, ctx) => {
              const names = questions.map((q) => q.name);
              if (Object.keys(answers).length !== names.length || !names.every((n) => Object.hasOwn(answers, n)))
                ctx.addIssue(unexpected());
            }),
          })
          .transform(() => new Map(questions.map((q): [string, Path] => [q.name, ['answers', q.name]]))),
      ),
    distribution: recordEntries,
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
    locate: (questions) =>
      decodeWith(
        z
          .looseObject({
            // One row per requested question, each named once; rows are matched by name, not by position.
            answers: z.array(z.looseObject({ name: z.string() })).superRefine((rows, ctx) => {
              const names = new Set(rows.map((row) => row.name));
              if (
                rows.length !== questions.length ||
                names.size !== rows.length ||
                !questions.every((q) => names.has(q.name))
              )
                ctx.addIssue(unexpected());
            }),
          })
          .transform(
            ({ answers }) =>
              new Map(
                questions.map((q): [string, Path] => [
                  q.name,
                  ['answers', answers.findIndex((row) => row.name === q.name)],
                ]),
              ),
          ),
      ),
    distribution: rowEntries,
    boolean: { tag: 'predicate', field: 'probability' },
  },
};

const reportedModel = decodeWith(
  // A reported model that is not a string, or is missing, is reported as unknown rather than rejecting the answers.
  z
    .looseObject({ model: z.unknown().optional() })
    .transform((body) => (typeof body.model === 'string' ? body.model : null)),
);

/**
 * Checks a parsed provider response against the questions asked. Only the fields the client reads are checked,
 * and a failure reports the code and path of each issue, never the value that was rejected.
 */
export function decodeDecisionResponse(
  protocol: DecisionProtocol,
  questions: readonly DecisionQuestion[],
): Decoder<DecodedDecisionResponse> {
  const adapter = adapters[protocol];
  const locate = adapter.locate(questions);
  const answerOf = questions.map((q) => [q.name, answerDecoder(adapter, q)] as const);
  return (input) => {
    const located = locate(input);
    if (!located.ok) return located;
    const issues: DecodeIssue[] = [];
    const answers: [string, DecisionAnswer][] = [];
    for (const [name, decode] of answerOf) {
      const result = decodeAt(located.value.get(name) ?? [], decode)(input);
      if (result.ok) answers.push([name, result.value]);
      else issues.push(...result.issues);
    }
    if (issues.length > 0) return { ok: false, issues };
    const model = reportedModel(input);
    if (!model.ok) return model;
    // Object.fromEntries defines each name as an own property, so a name such as __proto__ stays a key.
    return { ok: true, value: { reportedModel: model.value, answers: Object.fromEntries(answers) } };
  };
}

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

const MAX_REQUEST = 64 * 1024;
const MAX_RESPONSE = 128 * 1024;
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(REJECTED);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > MAX_RESPONSE) {
        await reader.cancel();
        throw new Error(REJECTED);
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
      let payload: unknown;
      try {
        payload = await readJson(response);
      } catch {
        throw new Error(REJECTED);
      }
      const decoded = decodeDecisionResponse(protocol, input.questions)(payload);
      if (!decoded.ok) throw new Error(REJECTED);
      return {
        protocol,
        requestedModel: model,
        reportedModel: decoded.value.reportedModel,
        answers: decoded.value.answers,
      };
    },
  };
}
