import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAttemptUsage } from '../src/agent/attempt-usage.ts';

const zero = {
  prompt_tokens: 0,
  completion_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  reasoning_tokens: 0,
};
const zeroTotals = { prompt: 0, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 };
const unknown = {
  requestedModel: null,
  actualModel: null,
  actualProvider: null,
  tokens: null,
  costAmount: null,
  costCurrency: null,
};

function stats(entries: unknown) {
  return { stats: { usage_to_metrics: entries } };
}

test('reads configured model and accumulated usage from a sanitized SDK conversation read', () => {
  const conversation = {
    execution_status: 'finished',
    agent: { llm: { model: 'example/requested' } },
    ...stats({
      sample: {
        model_name: 'example/requested',
        accumulated_token_usage: { ...zero, prompt_tokens: 12, completion_tokens: 4, model: 'example/requested' },
        accumulated_cost: 0.125,
      },
    }),
  };
  assert.deepEqual(parseAttemptUsage(conversation), {
    ...unknown,
    requestedModel: 'example/requested',
    tokens: { ...zeroTotals, prompt: 12, completion: 4 },
    costAmount: 0.125,
  });
});

test('distinguishes empty or partial counters from explicit zero', () => {
  for (const data of [null, [], {}, stats({}), stats({ sample: {} })]) {
    assert.deepEqual(parseAttemptUsage(data), unknown);
  }
  assert.deepEqual(parseAttemptUsage(stats({ sample: { accumulated_token_usage: { prompt_tokens: 0 } } })), unknown);
  assert.deepEqual(parseAttemptUsage(stats({ sample: { accumulated_token_usage: zero, accumulated_cost: 0 } })), {
    ...unknown,
    tokens: zeroTotals,
    costAmount: 0,
  });
});

test('keeps stats and accumulated counters ahead of legacy fallbacks', () => {
  const metrics = { usage_to_metrics: { sample: { token_usages: [zero], accumulated_cost: 3 } } };
  assert.deepEqual(parseAttemptUsage({ metrics }), { ...unknown, tokens: zeroTotals });
  assert.deepEqual(parseAttemptUsage({ metrics, ...stats({}) }), unknown);
  const data = stats({
    first: { accumulated_token_usage: zero, token_usages: [{ prompt_tokens: 99 }] },
    second: { token_usages: [{ prompt_tokens: 2 }, { prompt_tokens: 3 }] },
  });
  assert.deepEqual(parseAttemptUsage({ ...data, metrics }).tokens, { ...zeroTotals, prompt: 5 });
});

test('ignores malformed arrays and measurements without dropping valid neighbors', () => {
  const valid = { accumulated_token_usage: zero, accumulated_cost: 2 };
  assert.deepEqual(parseAttemptUsage(stats([valid])), unknown);
  assert.deepEqual(
    parseAttemptUsage(stats({ array: [valid], tokenArray: { accumulated_token_usage: [zero] } })),
    unknown,
  );
  for (const bad of [null, -1, NaN, Infinity, '0', false]) {
    const malformed = { accumulated_token_usage: { prompt_tokens: bad }, accumulated_cost: bad };
    assert.deepEqual(parseAttemptUsage(stats({ malformed })), unknown);
    assert.deepEqual(parseAttemptUsage(stats({ valid, malformed, array: [valid], nil: null })), {
      ...unknown,
      tokens: zeroTotals,
      costAmount: 2,
    });
  }
});

test('rejects overflowing token and cost sums', () => {
  const large = {
    accumulated_token_usage: { ...zero, prompt_tokens: Number.MAX_VALUE },
    accumulated_cost: Number.MAX_VALUE,
  };
  assert.deepEqual(parseAttemptUsage(stats({ first: large, second: large })), unknown);
});

test('configured model is independent of usage labels, which never identify resolved models or providers', () => {
  assert.deepEqual(parseAttemptUsage({ agent: { llm: { model: 'example/requested' } } }), {
    ...unknown,
    requestedModel: 'example/requested',
  });
  for (const model of ['', '   ', null, 123, ['example/requested']]) {
    assert.deepEqual(parseAttemptUsage({ agent: { llm: { model } } }), unknown);
  }
  for (const secondModel of ['example/a', 'example/b']) {
    assert.deepEqual(
      parseAttemptUsage(
        stats({
          'example/a': { model_name: 'example/a', accumulated_token_usage: { model: 'example/a' } },
          'example/b': { model_name: secondModel, accumulated_token_usage: { model: secondModel } },
        }),
      ),
      unknown,
    );
  }
});
