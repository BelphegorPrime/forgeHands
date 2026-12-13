import '../../src/ai/reflect.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { DecisionInput } from '../../src/ai/decision-client.ts';
import { createAiServices } from '../../src/ai/services.ts';

const input: DecisionInput = {
  evidence: 'A feature has a verified integration test.',
  questions: [{ name: 'ready', kind: 'boolean', instructions: 'Does the feature have integration coverage?' }],
};

test('independent AI scopes select their configured adapters without I/O during composition', async () => {
  const requests: string[] = [];
  const systemOne = createAiServices(
    { protocol: 'system-one', model: 'system-one-test', endpoint: 'https://local.example/decision' },
    async (url, init) => {
      requests.push(String(url));
      assert.equal(JSON.parse(String(init?.body)).model, 'system-one-test');
      assert.equal(JSON.parse(String(init?.body)).questions.ready.type, 'noul');
      return Response.json({ answers: { ready: { type: 'noul', noul: 0.75 } } });
    },
  );
  const openAi = createAiServices(
    { protocol: 'openai-decisions', model: 'openai-test', endpoint: 'https://remote.example/v1/decisions' },
    async (url, init) => {
      requests.push(String(url));
      assert.equal(JSON.parse(String(init?.body)).model, 'openai-test');
      assert.equal(JSON.parse(String(init?.body)).questions[0].type, 'predicate');
      return Response.json({ answers: [{ name: 'ready', type: 'predicate', probability: 0.25 }] });
    },
  );
  assert.deepEqual(requests, []);
  assert.notEqual(systemOne.decisions, openAi.decisions);
  const local = await systemOne.decisions.evaluate(input);
  const remote = await openAi.decisions.evaluate(input);
  assert.deepEqual(local.answers.ready, { kind: 'boolean', probability: 0.75 });
  assert.deepEqual(remote.answers.ready, { kind: 'boolean', probability: 0.25 });
  assert.deepEqual(requests, ['https://local.example/decision', 'https://remote.example/v1/decisions']);
});
