import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  configNumber,
  decodeBinaryFlag,
  decodeConfigHttpUrl,
  decodeConfigLogin,
  decodeJsonConfigObject,
  decodeNonEmptyConfigText,
  decodePlainConfigObject,
  decodeStringList,
} from '../src/config-decoders.ts';
import { type DecodeResult, decodeIssue, decodeRecord } from '../src/utils/decoder.ts';

// The hand-written decoders as they were before zod. Every case below must give the same result from the zod version.
const old = {
  record: (input: unknown): DecodeResult<Record<string, unknown>> =>
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? { ok: true, value: input as Record<string, unknown> }
      : decodeIssue('invalid_type'),
  plain(input: unknown): DecodeResult<Record<string, unknown>> {
    const decoded = old.record(input);
    if (!decoded.ok) return decoded;
    const proto = Object.getPrototypeOf(decoded.value);
    return proto === Object.prototype || proto === null ? decoded : decodeIssue('invalid_type');
  },
  flag: (input: unknown): DecodeResult<boolean> =>
    input === '1'
      ? { ok: true, value: true }
      : input === '0'
        ? { ok: true, value: false }
        : decodeIssue('unexpected_value'),
  number:
    (min: number, max: number, integer = true) =>
    (value: unknown): DecodeResult<number> => {
      const number = Number(value);
      return !Number.isFinite(number) || (integer && !Number.isInteger(number)) || number < min || number > max
        ? decodeIssue('unexpected_value')
        : { ok: true, value: number };
    },
  login: (input: unknown): DecodeResult<string> =>
    typeof input === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(input)
      ? { ok: true, value: input }
      : decodeIssue('invalid_format'),
  text: (input: unknown): DecodeResult<string> =>
    typeof input === 'string' && input.trim() !== '' ? { ok: true, value: input } : decodeIssue('invalid_type'),
  list: (input: unknown): DecodeResult<string[]> =>
    Array.isArray(input) && [...input].every((item) => typeof item === 'string')
      ? { ok: true, value: input }
      : decodeIssue('invalid_type'),
};

// Compare the outcome: the same verdict, the same codes and paths; for a success the same value (URLs by href).
// A coercion that throws (Number of an object without a prototype) must throw in both versions.
function outcome(run: () => DecodeResult<unknown>) {
  let result: DecodeResult<unknown>;
  try {
    result = run();
  } catch (error) {
    return { threw: (error as Error).constructor.name };
  }
  if (result.ok) return { ok: true, value: result.value instanceof URL ? result.value.href : result.value };
  return { ok: false, issues: result.issues.map((issue) => ({ code: issue.code, path: [...issue.path] })) };
}

function label(value: unknown): string {
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}

const samples: unknown[] = [
  undefined,
  null,
  0,
  1,
  '1',
  '0',
  '',
  ' ',
  'abc',
  '-x',
  'a_b.c-d',
  'x'.repeat(100),
  'x'.repeat(101),
  '1.5',
  '  7 ',
  '[]',
  '{}',
  [],
  [1, 'a'],
  ['a', 'b'],
  [''],
  Object.create(null),
  new Map(),
  new Date(),
  { a: 1 },
  { 1: 'x' },
  Number.NaN,
  Infinity,
  -1,
  5,
  10,
  11,
  2.5,
  99999999999999999999,
];

test('record and plain-object decoders match the hand-written ones for every sample', () => {
  for (const input of samples) {
    assert.deepEqual(
      outcome(() => decodeRecord(input)),
      outcome(() => old.record(input)),
      `record ${label(input)}`,
    );
    assert.deepEqual(
      outcome(() => decodePlainConfigObject(input)),
      outcome(() => old.plain(input)),
      `plain ${label(input)}`,
    );
  }
});

test('binary flag decoder matches for every sample', () => {
  for (const input of samples)
    assert.deepEqual(
      outcome(() => decodeBinaryFlag(input)),
      outcome(() => old.flag(input)),
      label(input),
    );
});

test('number decoders match for every sample and range', () => {
  for (const [min, max, integer] of [
    [0, 10, true],
    [1, 10, false],
    [-5, 5, true],
  ] as const) {
    const decoder = configNumber(min, max, integer);
    const reference = old.number(min, max, integer);
    for (const input of samples)
      assert.deepEqual(
        outcome(() => decoder(input)),
        outcome(() => reference(input)),
        `${label(input)} ${min}..${max}`,
      );
  }
});

test('login, text and list decoders match for every sample', () => {
  for (const input of samples) {
    assert.deepEqual(
      outcome(() => decodeConfigLogin(input)),
      outcome(() => old.login(input)),
      `login ${label(input)}`,
    );
    assert.deepEqual(
      outcome(() => decodeNonEmptyConfigText(input)),
      outcome(() => old.text(input)),
      `text ${label(input)}`,
    );
    assert.deepEqual(
      outcome(() => decodeStringList(input)),
      outcome(() => old.list(input)),
      `list ${label(input)}`,
    );
  }
});

test('a rejected value never appears in an issue, its code or its path', () => {
  const secret = 'SECRET DO NOT LOG 12345';
  for (const result of [
    configNumber(0, 1)(secret),
    decodeBinaryFlag(secret),
    decodeConfigLogin(secret),
    decodeStringList([secret, 1]),
    decodePlainConfigObject([secret]),
  ]) {
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('JSON objects keep their shape diagnostics: syntax is invalid_format, a non-object is invalid_type', () => {
  assert.deepEqual(
    outcome(() => decodeJsonConfigObject('{')),
    outcome(() => decodeIssue('invalid_format')),
  );
  assert.deepEqual(
    outcome(() => decodeJsonConfigObject('[]')),
    outcome(() => decodeIssue('invalid_type')),
  );
});
