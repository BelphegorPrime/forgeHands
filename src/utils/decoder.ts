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

export const decodeRecord: Decoder<Record<string, unknown>> = (input) =>
  input !== null && typeof input === 'object' && !Array.isArray(input)
    ? { ok: true, value: input as Record<string, unknown> }
    : decodeIssue('invalid_type');
