import { z } from 'zod';

/** Library-neutral errors for shape checks. Paths and codes never contain the rejected input value. */
export type DecodeIssue = {
  path: readonly (string | number)[];
  code: 'invalid_type' | 'invalid_format' | 'unexpected_value';
};

export type DecodeFailure = { ok: false; issues: readonly DecodeIssue[] };
export type DecodeResult<T> = { ok: true; value: T } | DecodeFailure;
export type Decoder<T> = (input: unknown) => DecodeResult<T>;

export function decodeIssue(code: DecodeIssue['code'], path: DecodeIssue['path'] = []): DecodeFailure {
  return { ok: false, issues: [{ code, path }] };
}

const CODES: readonly DecodeIssue['code'][] = ['invalid_type', 'invalid_format', 'unexpected_value'];

// A zod issue keeps only its code and path here. Its message and its `received` value can contain the rejected input, so they are dropped.
function codeOf(issue: z.core.$ZodIssue): DecodeIssue['code'] {
  const asked = (issue as { params?: { decode?: unknown } }).params?.decode;
  if (typeof asked === 'string' && (CODES as readonly string[]).includes(asked)) return asked as DecodeIssue['code'];
  if (issue.code === 'invalid_type' || issue.code === 'invalid_format') return issue.code;
  return 'unexpected_value';
}

export function decodeWith<T>(schema: z.ZodType<T>): Decoder<T> {
  return (input) => {
    const result = schema.safeParse(input);
    if (result.success) return { ok: true, value: result.data };
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.map((part) => (typeof part === 'number' ? part : String(part))),
      code: codeOf(issue),
    }));
    return { ok: false, issues };
  };
}

/** A decoder for a value that must satisfy `check`; a failure reports `decode`, whatever zod would have said. */
export function shape<T>(check: (value: unknown) => value is T, decode: DecodeIssue['code']): Decoder<T> {
  return decodeWith(
    z
      .unknown()
      .superRefine((value, ctx) => {
        if (!check(value)) ctx.addIssue({ code: 'custom', message: decode, params: { decode } });
      })
      .transform((value) => value as T),
  );
}

/**
 * Runs `decode` on the value at a nested key path and reports its issues under the full path.
 * A missing or non-object step is reported as invalid_type at the last reachable key. Keys come from the schema, never from the input, so no path carries a rejected value.
 */
export function decodeAt<T>(path: readonly (string | number)[], decode: Decoder<T>): Decoder<T> {
  return (input) => {
    let current: unknown = input;
    for (const [depth, key] of path.entries()) {
      if (typeof current !== 'object' || current === null) return decodeIssue('invalid_type', path.slice(0, depth));
      // Own properties only, so an inherited name such as `constructor` is never read as a value.
      current = Object.hasOwn(current, key) ? (current as Record<string | number, unknown>)[key] : undefined;
    }
    const result = decode(current);
    if (result.ok) return result;
    return { ok: false, issues: result.issues.map((issue) => ({ path: [...path, ...issue.path], code: issue.code })) };
  };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const decodeRecord: Decoder<Record<string, unknown>> = shape(isRecord, 'invalid_type');
