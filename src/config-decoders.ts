import { URL } from 'node:url';
import { type Decoder, decodeIssue, decodeRecord } from './utils/decoder.ts';

export const decodePlainConfigObject: Decoder<Record<string, unknown>> = (input) => {
  const decoded = decodeRecord(input);
  if (!decoded.ok) return decoded;
  const proto = Object.getPrototypeOf(decoded.value);
  return proto === Object.prototype || proto === null ? decoded : decodeIssue('invalid_type');
};

export const decodeJsonConfigObject: Decoder<Record<string, unknown>> = (input) => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input as string);
  } catch {
    return decodeIssue('invalid_format');
  }
  return decodeRecord(parsed);
};

export const decodeConfigHttpUrl: Decoder<URL> = (input) => {
  let url: URL;
  try {
    url = new URL(input as string);
  } catch {
    return decodeIssue('invalid_format');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password)
    return decodeIssue('unexpected_value');
  return { ok: true, value: url };
};

export const decodeBinaryFlag: Decoder<boolean> = (input) =>
  input === '1'
    ? { ok: true, value: true }
    : input === '0'
      ? { ok: true, value: false }
      : decodeIssue('unexpected_value');

// These env settings accept Number coercion, unlike a number supplied inside JSON.
export function configNumber(min: number, max: number, integer = true): Decoder<number> {
  return (value) => {
    const number = Number(value);
    return !Number.isFinite(number) || (integer && !Number.isInteger(number)) || number < min || number > max
      ? decodeIssue('unexpected_value')
      : { ok: true, value: number };
  };
}

export const decodeConfigLogin: Decoder<string> = (input) =>
  typeof input === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(input)
    ? { ok: true, value: input }
    : decodeIssue('invalid_format');

export const decodeNonEmptyConfigText: Decoder<string> = (input) =>
  typeof input === 'string' && input.trim() !== '' ? { ok: true, value: input } : decodeIssue('invalid_type');

export const decodeStringList: Decoder<string[]> = (input) =>
  Array.isArray(input) && [...input].every((item) => typeof item === 'string')
    ? { ok: true, value: input }
    : decodeIssue('invalid_type');
