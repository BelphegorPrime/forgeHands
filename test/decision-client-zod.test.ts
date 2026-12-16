import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDecisionClient,
  type DecisionInput,
  type DecisionQuestion,
  decodeDecisionResponse,
} from '../src/ai/decision-client.ts';

const questions: readonly DecisionQuestion[] = [
  { name: 'replaced', kind: 'boolean', instructions: 'Does at least one requirement change?' },
  {
    name: 'relationship',
    kind: 'choice',
    instructions: 'Pick the relationship.',
    options: [
      { value: 'partial', description: 'One part still applies' },
      { value: 'full', description: 'All parts replaced' },
    ],
  },
  {
    name: 'overlap',
    kind: 'score',
    instructions: 'How much meaning overlaps?',
    levels: [
      { label: 'None', description: 'Nothing applies' },
      { label: 'High', description: 'Most applies' },
    ],
  },
];

// A System One answer set that the client accepts; each test edits a fresh copy.
const systemOne = () => ({
  model: 'kev-4b',
  answers: {
    replaced: { type: 'noul', noul: 0.8 },
    relationship: {
      type: 'choice',
      choice: 'partial',
      probabilities: { partial: 0.92, full: 0.08 },
      confidence: 0.67,
    },
    overlap: { type: 'score', score: 0.4, probabilities: { 0: 0.6, 1: 0.4 } },
  },
});

// An OpenAI Decisions answer set that the client accepts; rows are matched by name.
const openai = () => ({
  model: 'gpt-6-luna',
  answers: [
    {
      name: 'overlap',
      type: 'score',
      score: 0.25,
      probabilities: [
        { value: 0, probability: 0.75 },
        { value: 1, probability: 0.25 },
      ],
    },
    {
      name: 'relationship',
      type: 'choice',
      choice: 'partial',
      probabilities: [
        { value: 'full', probability: 0.1 },
        { value: 'partial', probability: 0.9 },
      ],
      confidence: 0.8,
    },
    { name: 'replaced', type: 'predicate', probability: 0.7 },
  ],
});

type Edit = (payload: any) => void;

test('a System One response with unknown fields is accepted and only the read fields are returned', () => {
  const payload: any = systemOne();
  payload.usage = { total_tokens: 12 };
  payload.version = { build: 'x' };
  payload.answers.replaced.reasoning = 'not read';
  payload.answers.relationship.extra = [1, 2];
  const result = decodeDecisionResponse('system-one', questions)(payload);
  assert.deepEqual(result, {
    ok: true,
    value: {
      reportedModel: 'kev-4b',
      answers: {
        replaced: { kind: 'boolean', probability: 0.8 },
        relationship: {
          kind: 'choice',
          value: 'partial',
          probabilities: [
            ['partial', 0.92],
            ['full', 0.08],
          ],
          confidence: 0.67,
        },
        overlap: {
          kind: 'score',
          value: 0.4,
          probabilities: [
            ['0', 0.6],
            ['1', 0.4],
          ],
          confidence: null,
        },
      },
    },
  });
});

test('an OpenAI Decisions response with unknown fields is accepted and rows are matched by name', () => {
  const payload: any = openai();
  payload.id = 'resp_1';
  payload.answers[0].rationale = 'not read';
  payload.answers[1].probabilities[0].note = 'not read';
  const result = decodeDecisionResponse('openai-decisions', questions)(payload);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.answers.replaced, { kind: 'boolean', probability: 0.7 });
  assert.equal(result.value.answers.overlap?.kind, 'score');
  assert.equal(result.value.reportedModel, 'gpt-6-luna');
});

test('a reported model that is missing or not a string is accepted as an unknown model', () => {
  const missing: any = systemOne();
  delete missing.model;
  const numeric: any = systemOne();
  numeric.model = 4;
  for (const payload of [missing, numeric]) {
    const result = decodeDecisionResponse('system-one', questions)(payload);
    assert.equal(result.ok && result.value.reportedModel, null);
    assert.equal(result.ok && result.value.answers.replaced?.kind, 'boolean');
  }
});

test('a refusal is accepted whatever else the answer carries', () => {
  const payload: any = systemOne();
  payload.answers.replaced = { type: 'refusal', reason: 'not read', noul: 'ignored' };
  const result = decodeDecisionResponse('system-one', questions)(payload);
  assert.equal(result.ok && result.value.answers.replaced?.kind, 'refusal');
});

const systemOneRejections: [string, Edit, { path: (string | number)[]; code: string }][] = [
  ['the answers container is missing', (p) => delete p.answers, { path: ['answers'], code: 'invalid_type' }],
  ['the answers container is an array', (p) => (p.answers = []), { path: ['answers'], code: 'invalid_type' }],
  [
    'an answer for a question is missing',
    (p) => delete p.answers.replaced,
    { path: ['answers'], code: 'unexpected_value' },
  ],
  [
    'an answer for a question that was not asked is present',
    (p) => (p.answers.unasked = { type: 'noul', noul: 0.1 }),
    { path: ['answers'], code: 'unexpected_value' },
  ],
  [
    'a boolean probability is a string',
    (p) => (p.answers.replaced.noul = 'x'),
    { path: ['answers', 'replaced', 'noul'], code: 'invalid_type' },
  ],
  [
    'a boolean probability is above one',
    (p) => (p.answers.replaced.noul = 1.5),
    { path: ['answers', 'replaced', 'noul'], code: 'unexpected_value' },
  ],
  [
    'an answer type is not the question kind',
    (p) => (p.answers.relationship.type = 'score'),
    { path: ['answers', 'relationship', 'type'], code: 'unexpected_value' },
  ],
  [
    'a choice is missing',
    (p) => delete p.answers.relationship.choice,
    { path: ['answers', 'relationship', 'choice'], code: 'invalid_type' },
  ],
  [
    'a choice is not one of the options',
    (p) => (p.answers.relationship.choice = 'other'),
    { path: ['answers', 'relationship', 'choice'], code: 'unexpected_value' },
  ],
  [
    'the probabilities of a choice are missing',
    (p) => delete p.answers.relationship.probabilities,
    { path: ['answers', 'relationship', 'probabilities'], code: 'invalid_type' },
  ],
  [
    'one probability of a choice is a string',
    (p) => (p.answers.relationship.probabilities.partial = 'x'),
    { path: ['answers', 'relationship', 'probabilities', 0, 1], code: 'invalid_type' },
  ],
  [
    'a choice has a probability for a value that is not an option',
    (p) => (p.answers.relationship.probabilities.other = 0),
    { path: ['answers', 'relationship', 'probabilities'], code: 'unexpected_value' },
  ],
  [
    'the probabilities of a choice do not sum to one',
    (p) => (p.answers.relationship.probabilities.full = 0.5),
    { path: ['answers', 'relationship', 'probabilities'], code: 'unexpected_value' },
  ],
  [
    'the confidence is above one',
    (p) => (p.answers.relationship.confidence = 2),
    { path: ['answers', 'relationship', 'confidence'], code: 'unexpected_value' },
  ],
  [
    'a score is a string',
    (p) => (p.answers.overlap.score = 'x'),
    { path: ['answers', 'overlap', 'score'], code: 'invalid_type' },
  ],
  [
    'a score is above the last level',
    (p) => (p.answers.overlap.score = 2),
    { path: ['answers', 'overlap', 'score'], code: 'unexpected_value' },
  ],
];

for (const [name, edit, expected] of systemOneRejections) {
  test(`a System One response is rejected when ${name}, with the code and path of the field`, () => {
    const payload: any = systemOne();
    edit(payload);
    assert.deepEqual(decodeDecisionResponse('system-one', questions)(payload), {
      ok: false,
      issues: [expected],
    });
  });
}

const openaiRejections: [string, Edit, { path: (string | number)[]; code: string }][] = [
  ['the answers container is an object', (p) => (p.answers = {}), { path: ['answers'], code: 'invalid_type' }],
  ['a row has no name', (p) => delete p.answers[0].name, { path: ['answers', 0, 'name'], code: 'invalid_type' }],
  [
    'two rows have the same name',
    (p) => (p.answers[1].name = 'replaced'),
    { path: ['answers'], code: 'unexpected_value' },
  ],
  [
    'a row names a question that was not asked',
    (p) => (p.answers[2].name = 'unasked'),
    { path: ['answers'], code: 'unexpected_value' },
  ],
  [
    'a predicate probability is a string',
    (p) => (p.answers[2].probability = 'x'),
    { path: ['answers', 2, 'probability'], code: 'invalid_type' },
  ],
  [
    'a distribution value is not a string or a safe integer',
    (p) => (p.answers[0].probabilities[0].value = 1.5),
    { path: ['answers', 0, 'probabilities', 0, 'value'], code: 'unexpected_value' },
  ],
  [
    'a distribution row has no value',
    (p) => delete p.answers[0].probabilities[0].value,
    { path: ['answers', 0, 'probabilities', 0, 'value'], code: 'unexpected_value' },
  ],
  [
    'a distribution row has an object as probability',
    (p) => (p.answers[1].probabilities[0].probability = {}),
    { path: ['answers', 1, 'probabilities', 0, 1], code: 'invalid_type' },
  ],
];

for (const [name, edit, expected] of openaiRejections) {
  test(`an OpenAI Decisions response is rejected when ${name}, with the code and path of the field`, () => {
    const payload: any = openai();
    edit(payload);
    assert.deepEqual(decodeDecisionResponse('openai-decisions', questions)(payload), {
      ok: false,
      issues: [expected],
    });
  });
}

test('a probability that parses to Infinity is rejected as not a number', () => {
  const text = JSON.stringify(systemOne()).replace('"noul":0.8', '"noul":1e400');
  assert.equal(text.includes('1e400'), true);
  assert.deepEqual(decodeDecisionResponse('system-one', questions)(JSON.parse(text)), {
    ok: false,
    issues: [{ path: ['answers', 'replaced', 'noul'], code: 'invalid_type' }],
  });
});

test('an answer named __proto__ is kept as an own key, not as the prototype of the answers', () => {
  const one = [{ name: '__proto__', kind: 'boolean', instructions: 'Is it?' }] as const;
  const payload = { answers: [{ name: '__proto__', type: 'predicate', probability: 0.5 }] };
  const result = decodeDecisionResponse('openai-decisions', one as never)(payload);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(Object.getPrototypeOf(result.value.answers), Object.prototype);
  assert.equal(Object.hasOwn(result.value.answers, '__proto__'), true);
});

test('a rejected response never puts its values into the decoder issues', () => {
  const secret = 'SECRET-RESPONSE-VALUE-7f3a';
  const cases: Edit[] = [
    (p) => (p.answers.replaced.noul = secret),
    (p) => (p.answers.relationship.choice = secret),
    (p) => (p.answers.relationship.probabilities[secret] = 0),
    (p) => (p.answers.relationship.confidence = secret),
    (p) => (p.answers[secret] = { type: 'noul', noul: 0.1 }),
  ];
  for (const edit of cases) {
    const payload: any = systemOne();
    edit(payload);
    const result = decodeDecisionResponse('system-one', questions)(payload);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
  }
});

test('the client reports a rejected response with a fixed message and no part of the response', async () => {
  const secret = 'SECRET-RESPONSE-VALUE-9c1d';
  const bad = { ...systemOne(), answers: { ...systemOne().answers, relationship: { type: 'choice', choice: secret } } };
  const client = createDecisionClient(
    { protocol: 'system-one', model: 'kev-latest', endpoint: 'http://127.0.0.1:8000/v1/systemone' },
    async () => Response.json(bad),
  );
  const input: DecisionInput = { evidence: 'Evidence.', questions };
  await assert.rejects(client.evaluate(input), (error: Error) => {
    assert.equal(error.message, 'Invalid decision provider response');
    assert.doesNotMatch(error.message, new RegExp(secret));
    return true;
  });
});
