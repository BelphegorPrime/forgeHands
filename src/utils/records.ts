import { decodeRecord } from './decoder.ts';

/** A plain object: not null, not an array. Checks shape only; it does not copy or validate the fields. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The fields of a value that must be an object; anything else reads as no fields, so a lookup on it yields undefined.
export const asRecord = (value: unknown): Record<string, unknown> => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : {};
};
