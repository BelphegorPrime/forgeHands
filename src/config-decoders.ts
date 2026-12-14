import { URL } from 'node:url';
import { z } from 'zod';
import { type Decoder, decodeIssue, decodeRecord, decodeWith, isRecord, shape } from './utils/decoder.ts';

export const decodePlainConfigObject: Decoder<Record<string, unknown>> = shape(
  (value): value is Record<string, unknown> => {
    if (!isRecord(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  },
  'invalid_type',
);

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

export const decodeBinaryFlag: Decoder<boolean> = decodeWith(z.enum(['0', '1']).transform((flag) => flag === '1'));

// These env settings accept Number coercion, unlike a number supplied inside JSON.
export function configNumber(min: number, max: number, integer = true): Decoder<number> {
  return decodeWith(
    z
      .unknown()
      .transform((value) => Number(value))
      .superRefine((number, ctx) => {
        const valid =
          Number.isFinite(number) && (!integer || Number.isInteger(number)) && number >= min && number <= max;
        if (!valid)
          ctx.addIssue({ code: 'custom', message: 'unexpected_value', params: { decode: 'unexpected_value' } });
      }),
  );
}

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
export const decodeConfigLogin: Decoder<string> = shape(
  (value): value is string => typeof value === 'string' && LOGIN.test(value),
  'invalid_format',
);

export const decodeNonEmptyConfigText: Decoder<string> = shape(
  (value): value is string => typeof value === 'string' && value.trim() !== '',
  'invalid_type',
);

export const decodeStringList: Decoder<string[]> = shape(
  (value): value is string[] => Array.isArray(value) && [...value].every((item) => typeof item === 'string'),
  'invalid_type',
);
