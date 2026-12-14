import { configNumber, decodeBinaryFlag, decodeConfigHttpUrl } from '../../config-decoders.ts';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// owner/name; GitLab projects may sit in subgroups (group/sub/name).
export const REPO = /^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/;

export function httpUrl(value: string, name: string): URL {
  const decoded = decodeConfigHttpUrl(value);
  if (!decoded.ok) {
    if (decoded.issues[0]?.code === 'invalid_format') throw new Error(name + ' must be a valid URL');
    throw new Error(name + ' requires http(s) and no embedded credentials');
  }
  return decoded.value;
}

export function positiveInt<F extends number | null>(
  value: unknown,
  fallback: F,
  name: string,
  max = 100000,
): number | F {
  if (value === undefined || value === '') return fallback;
  const decoded = configNumber(1, max)(value);
  if (!decoded.ok) throw new Error(name + ' must be an integer between 1 and ' + max);
  return decoded.value;
}

// LEDGER_SYNC_HOURS (0 = off) and STATUS_HIDE_DAYS (0 = hide nothing): whole numbers with a default.
export function wholeOf(value: string | undefined, fallback: number, name: string, max: number): number {
  if (value === undefined || value === '') return fallback;
  const decoded = configNumber(0, max)(value);
  if (!decoded.ok) throw new Error(name + ' must be an integer between 0 and ' + max);
  return decoded.value;
}

// A 0/1 switch with a default; any other value is a mistake worth a clear message.
export function switchDefault(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value === '') return fallback;
  const decoded = decodeBinaryFlag(value);
  if (!decoded.ok) throw new Error(name + ' must be 0 or 1');
  return decoded.value;
}

// A 0/1 switch that is off unless set to 1; any other value is a mistake worth a clear message.
export function switchOff(value: string | undefined, name: string): boolean {
  return switchDefault(value, false, name);
}
