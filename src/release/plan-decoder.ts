export type DecodeIssue = {
  path: readonly (string | number)[];
  code: 'invalid_type' | 'invalid_format' | 'unexpected_value';
};

export type DecodeResult<T> = { ok: true; value: T } | { ok: false; issues: readonly DecodeIssue[] };

export type Decoder<T> = (input: unknown) => DecodeResult<T>;

export type RcPlan = { repository: string; tag: string; sourceSha: string; artifactDigest: string };
export const RC_JOURNAL_VERSION = 1;

const object = (input: unknown): Record<string, unknown> | null =>
  input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;

const issue = (code: DecodeIssue['code'], key?: string): DecodeResult<never> => ({
  ok: false,
  issues: [{ code, path: key === undefined ? [] : [key] }],
});

function decodeFields(input: Record<string, unknown>): DecodeResult<RcPlan> {
  const { repository, tag, sourceSha, artifactDigest } = input;
  if (typeof repository !== 'string') return issue('invalid_type', 'repository');
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository)) return issue('invalid_format', 'repository');
  if (typeof tag !== 'string') return issue('invalid_type', 'tag');
  if (!/^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(tag) || tag.endsWith('.') || tag.includes('..'))
    return issue('invalid_format', 'tag');
  if (typeof sourceSha !== 'string') return issue('invalid_type', 'sourceSha');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sourceSha) || !/[1-9a-f]/.test(sourceSha))
    return issue('invalid_format', 'sourceSha');
  if (typeof artifactDigest !== 'string') return issue('invalid_type', 'artifactDigest');
  if (!/^sha256:[0-9a-f]{64}$/.test(artifactDigest)) return issue('invalid_format', 'artifactDigest');
  return { ok: true, value: { repository: repository.toLowerCase(), tag, sourceSha, artifactDigest } };
}

// These decoders only check the boundary format. Whether the plan is eligible or conflicts is a caller decision.
export const decodeRcPlan: Decoder<RcPlan> = (input) => {
  const record = object(input);
  if (!record) return issue('invalid_type');
  if (record.status !== 'planned') return issue('unexpected_value', 'status');
  return decodeFields(record);
};

export const decodeRcJournalEntry: Decoder<RcPlan> = (input) => {
  const record = object(input);
  if (!record) return issue('invalid_type');
  if (record.version !== RC_JOURNAL_VERSION) return issue('unexpected_value', 'version');
  return decodeFields(record);
};
