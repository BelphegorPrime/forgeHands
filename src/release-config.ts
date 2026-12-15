import {
  decodeConfigHttpUrl,
  decodeNonEmptyConfigText,
  decodePlainConfigObject,
  decodeStringList,
} from './config-decoders.ts';
import type { ReleaseArtifact, ReleaseDeployment, ReleaseFieldContext } from './types.ts';
import { type DecodeResult, type Decoder, decodeIssue } from './utils/decoder.ts';

function fail(ctx: ReleaseFieldContext, text: string): never {
  throw new Error(ctx.source + '[' + ctx.repository + '].' + ctx.field + ': ' + text);
}

const decodeReleaseFile: Decoder<string> = (value) => {
  if (typeof value !== 'string') return decodeIssue('invalid_type');
  if (
    value.trim() === '' ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:/.test(value) ||
    value.split(/[\\/]/).some((segment) => segment === '..')
  )
    return decodeIssue('invalid_format');
  return { ok: true, value };
};

export function parseReleaseFile(value: unknown, ctx: ReleaseFieldContext): string {
  const decoded = decodeReleaseFile(value);
  if (!decoded.ok) fail(ctx, 'must be a safe relative file path');
  return decoded.value;
}

// The wait for an artifact after its tag: whole minutes, one to a day. Absent keeps the default of 60 minutes.
const decodeTimeoutMinutes = (value: unknown): DecodeResult<number | undefined> => {
  if (value === undefined) return { ok: true, value };
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 1440)
    return decodeIssue('invalid_type', ['timeout_minutes']);
  return { ok: true, value: value as number };
};

const decodeReleaseArtifact: Decoder<ReleaseArtifact | undefined> = (value) => {
  if (value === undefined) return { ok: true, value };
  // Only a plain object carries configuration; a class instance can hide behaviour behind its prototype.
  const decoded = decodePlainConfigObject(value);
  if (!decoded.ok) return decoded;
  const input = decoded.value;
  const timeout = decodeTimeoutMinutes(input.timeout_minutes);
  if (!timeout.ok) return timeout;
  const timeoutMinutes = timeout.value === undefined ? {} : { timeoutMinutes: timeout.value };
  if (input.kind === 'container') {
    const image = decodeNonEmptyConfigText(input.image);
    if (!image.ok) return decodeIssue('invalid_type', ['image']);
    if (input.tag_forms === undefined)
      return { ok: true, value: { kind: 'container', image: image.value, ...timeoutMinutes } };
    const forms = decodeStringList(input.tag_forms);
    if (!forms.ok || forms.value.some((form) => form.trim() === '')) return decodeIssue('invalid_type', ['tag_forms']);
    return { ok: true, value: { kind: 'container', image: image.value, tagForms: forms.value, ...timeoutMinutes } };
  }
  if (input.kind === 'npm') {
    const packageName = decodeNonEmptyConfigText(input.package);
    if (!packageName.ok) return decodeIssue('invalid_type', ['package']);
    const registry = input.registry;
    if (typeof registry !== 'string' || !decodeConfigHttpUrl(registry).ok)
      return decodeIssue('invalid_format', ['registry']);
    return { ok: true, value: { kind: 'npm', package: packageName.value, registry, ...timeoutMinutes } };
  }
  return decodeIssue('unexpected_value', ['kind']);
};

function releaseConfigValue<T>(
  decoded: DecodeResult<T>,
  ctx: ReleaseFieldContext,
  messageOf: (field: string | number | undefined) => string,
): T {
  if (decoded.ok) return decoded.value;
  const field = decoded.issues[0]?.path[0];
  return fail(field === undefined ? ctx : { ...ctx, field: ctx.field + '.' + field }, messageOf(field));
}

export function parseReleaseArtifact(value: unknown, ctx: ReleaseFieldContext): ReleaseArtifact | undefined {
  return releaseConfigValue(decodeReleaseArtifact(value), ctx, (field) => {
    switch (field) {
      case 'image':
      case 'package':
        return 'must be a non-empty string';
      case 'tag_forms':
        return 'must be an array of non-empty strings';
      case 'registry':
        return 'must be an http(s) URL without credentials';
      case 'kind':
        return 'must be "container" or "npm"';
      case 'timeout_minutes':
        return 'must be a whole number of minutes from 1 to 1440';
      default:
        return 'must be an object';
    }
  });
}

function releaseDeploymentDecoder(isRepositoryKey: (key: string) => boolean): Decoder<ReleaseDeployment | undefined> {
  return (value) => {
    if (value === undefined) return { ok: true, value };
    const decoded = decodePlainConfigObject(value);
    if (!decoded.ok) return decoded;
    const input = decoded.value;
    const repository = input.repository;
    if (typeof repository !== 'string' || !isRepositoryKey(repository))
      return decodeIssue('invalid_format', ['repository']);
    const file = decodeReleaseFile(input.file);
    if (!file.ok) return decodeIssue('invalid_format', ['file']);
    const pinPattern = decodeNonEmptyConfigText(input.pin_pattern);
    if (!pinPattern.ok) return decodeIssue('invalid_type', ['pin_pattern']);
    return { ok: true, value: { repository, file: file.value, pinPattern: pinPattern.value } };
  };
}

export function parseReleaseDeployment(
  value: unknown,
  ctx: ReleaseFieldContext,
  isRepositoryKey: (key: string) => boolean,
): ReleaseDeployment | undefined {
  return releaseConfigValue(releaseDeploymentDecoder(isRepositoryKey)(value), ctx, (field) => {
    switch (field) {
      case 'repository':
        return 'must be a repository key such as owner/name';
      case 'file':
        return 'must be a safe relative file path';
      case 'pin_pattern':
        return 'must be a non-empty string';
      default:
        return 'must be an object';
    }
  });
}
