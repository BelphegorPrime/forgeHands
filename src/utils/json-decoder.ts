import { type Decoder, decodeIssue } from './decoder.ts';

/** Decode syntax alone; the receiver still owns the parsed value's shape and trust checks. */
export const decodeJsonText: Decoder<unknown> = (input) => {
  if (typeof input !== 'string') return decodeIssue('invalid_type');
  try {
    return { ok: true, value: JSON.parse(input) };
  } catch {
    return decodeIssue('invalid_format');
  }
};
