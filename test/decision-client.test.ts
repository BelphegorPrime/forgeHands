import assert from 'node:assert/strict';
import test from 'node:test';
import { createDecisionClient, type DecisionInput } from '#src/ai/decision-client.js';

const payload: DecisionInput = {
  evidence: 'A new decision supersedes only one requirement.',
  questions: [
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
  ],
};

test('System One uses named questions, criteria and noul; confidence is distinct from probability', async () => {
  const client = createDecisionClient(
    { protocol: 'system-one', model: 'kev-latest', endpoint: 'http://127.0.0.1:8000/v1/systemone' },
    async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:8000/v1/systemone');
      assert.equal(init?.redirect, 'error');
      const req = JSON.parse(String(init?.body));
      assert.equal(req.state, payload.evidence);
      assert.deepEqual(req.questions.replaced, { type: 'noul', instructions: payload.questions[0].instructions });
      assert.deepEqual(req.questions.relationship.criteria, {
        partial: 'One part still applies',
        full: 'All parts replaced',
      });
      assert.deepEqual(req.questions.overlap.criteria, ['None: Nothing applies', 'High: Most applies']);
      return Response.json({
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
    },
  );
  assert.deepEqual(await client.evaluate(payload), {
    protocol: 'system-one',
    requestedModel: 'kev-latest',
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
  });
});

const openConfig = {
  protocol: 'openai-decisions',
  model: 'gpt-6-luna',
  endpoint: 'https://api.example/v1/decisions',
} as const;

test('OpenAI Decisions uses named array rows and normalizes its predicate, choice and score', async () => {
  const client = createDecisionClient({ ...openConfig, apiKey: 'fixture-only' }, async (url, init) => {
    assert.equal(url, openConfig.endpoint);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-only');
    const req = JSON.parse(String(init?.body));
    assert.equal(req.input, payload.evidence);
    assert.deepEqual(
      req.questions.map((q: { type: string }) => q.type),
      ['predicate', 'choice', 'score'],
    );
    assert.deepEqual(req.questions[1].choices, (payload.questions[1] as { options: unknown }).options);
    assert.deepEqual(req.questions[2].levels, (payload.questions[2] as { levels: unknown }).levels);
    return Response.json({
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
  });
  const result = await client.evaluate(payload);
  assert.deepEqual(result.answers.replaced, { kind: 'boolean', probability: 0.7 });
  assert.deepEqual(result.answers.relationship, {
    kind: 'choice',
    value: 'partial',
    confidence: 0.8,
    probabilities: [
      ['partial', 0.9],
      ['full', 0.1],
    ],
  });
  assert.deepEqual(result.answers.overlap, {
    kind: 'score',
    value: 0.25,
    confidence: null,
    probabilities: [
      ['0', 0.75],
      ['1', 0.25],
    ],
  });
});

const boolOnly = { ...payload, questions: [payload.questions[0]!] };
test('refusals are explicit; extra, missing or duplicate answers and invalid probabilities fail closed', async () => {
  const predict = { name: 'replaced', type: 'predicate', probability: 0.9 };
  const make = (answers: unknown) => createDecisionClient(openConfig, async () => Response.json({ answers }));
  assert.deepEqual(
    (await make([{ name: 'replaced', type: 'refusal', reason: 'internal detail' }]).evaluate(boolOnly)).answers
      .replaced,
    { kind: 'refusal' },
  );
  for (const answers of [
    [],
    [predict, predict],
    [{ ...predict, name: 'not-requested' }],
    [{ ...predict, probability: 1.01 }],
  ]) {
    await assert.rejects(make(answers).evaluate(boolOnly), /Invalid decision provider response/);
  }
  await assert.rejects(
    make([
      {
        name: 'relationship',
        type: 'choice',
        choice: 'unknown',
        probabilities: [
          { value: 'full', probability: 0.2 },
          { value: 'partial', probability: 0.8 },
        ],
      },
    ]).evaluate({ ...payload, questions: [payload.questions[1]!] }),
    /Invalid decision provider response/,
  );
});

test('bad input sends nothing, returns sanitized failures, and does not retry or fall back', async () => {
  let calls = 0;
  const client = createDecisionClient({ ...openConfig, apiKey: 'fixture-only' }, async () => {
    calls++;
    return new Response('body with private input', { status: 429 });
  });
  assert.equal(calls, 0);
  await assert.rejects(
    client.evaluate({ ...payload, questions: [payload.questions[0]!, payload.questions[0]!] }),
    /duplicate/,
  );
  await assert.rejects(client.evaluate({ ...boolOnly, evidence: 'a'.repeat(65_536) }), /too large/);
  assert.equal(calls, 0);
  await assert.rejects(client.evaluate(boolOnly), { message: 'Decision provider HTTP 429' });
  assert.equal(calls, 1);
  assert.throws(
    () => createDecisionClient({ ...openConfig, endpoint: 'http://remote.example/v1/decisions' }, fetch),
    /HTTPS/,
  );
  assert.throws(
    () => createDecisionClient({ ...openConfig, endpoint: 'https://a:b@remote.example/v1/decisions' }, fetch),
    /credentials/,
  );
});

test('respects caller cancellation and caps a provider response body', async () => {
  const controller = new AbortController();
  const client = createDecisionClient(openConfig, async (_url, init) => {
    assert.equal(init?.signal?.aborted, true);
    throw new Error('not exposed');
  });
  controller.abort();
  await assert.rejects(client.evaluate(boolOnly, controller.signal), { message: 'Decision provider request failed' });
  const large = createDecisionClient(openConfig, async () => new Response('x'.repeat(128 * 1024 + 1)));
  await assert.rejects(large.evaluate(boolOnly), /Invalid decision provider response/);
});
