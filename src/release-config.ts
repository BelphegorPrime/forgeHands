import { URL } from 'node:url';
import { z } from 'zod';
import type { ReleaseArtifact, ReleaseDeployment, ReleaseFieldContext } from './types.ts';
import { type DecodeIssue, type DecodeResult, type Decoder, decodeWith, isRecord } from './utils/decoder.ts';

function fail(ctx: ReleaseFieldContext, text: string): never {
  throw new Error(ctx.source + '[' + ctx.repository + '].' + ctx.field + ': ' + text);
}

// A rule reports one of our own codes in place of zod's message, so no rejected value leaves the decoder.
function ensure<T>(schema: z.ZodType<T>, ok: (value: T) => boolean, code: DecodeIssue['code']): z.ZodType<T> {
  return schema.superRefine((value, ctx) => {
    if (!ok(value)) ctx.addIssue({ code: 'custom', message: code, params: { decode: code } });
  });
}

const isSafeRelativeFile = (value: string): boolean =>
  !(
    value.trim() === '' ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:/.test(value) ||
    value.split(/[\\/]/).some((segment) => segment === '..')
  );

const isNonBlank = (value: string): boolean => value.trim() !== '';

const isHttpUrl = (value: string): boolean => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
};

// Only a plain object carries configuration; a class instance can hide behaviour behind its prototype.
const plainObject = ensure(
  z.any(),
  (value): boolean => {
    if (!isRecord(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  },
  'invalid_type',
).transform((value) => value as Record<string, unknown>);

const releaseFileSchema = ensure(z.string(), isSafeRelativeFile, 'invalid_format');
const decodeReleaseFile = decodeWith(releaseFileSchema);

export function parseReleaseFile(value: unknown, ctx: ReleaseFieldContext): string {
  const decoded = decodeReleaseFile(value);
  if (!decoded.ok) fail(ctx, 'must be a safe relative file path');
  return decoded.value;
}

// The wait for an artifact after its tag: whole minutes, one to a day. Absent keeps the default of 60 minutes.
const timeoutMinutes = ensure(
  z.any(),
  (value) =>
    value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 1440),
  'invalid_type',
).optional();

// A tag form list: an array of non-blank strings; absent is allowed and handled by the caller.
const tagForms = ensure(
  z.any(),
  (value) =>
    value === undefined ||
    (Array.isArray(value) && [...value].every((item) => typeof item === 'string' && isNonBlank(item))),
  'invalid_type',
).optional();

const artifactHead = z.looseObject({ timeout_minutes: timeoutMinutes, kind: z.enum(['container', 'npm']) });

// Each variant repeats timeout_minutes so the value survives the union; the head has already checked it.
const containerArtifact = z.object({
  kind: z.literal('container'),
  timeout_minutes: timeoutMinutes,
  image: ensure(z.string(), isNonBlank, 'invalid_type'),
  tag_forms: tagForms,
});

const npmArtifact = z.object({
  kind: z.literal('npm'),
  timeout_minutes: timeoutMinutes,
  package: ensure(z.string(), isNonBlank, 'invalid_type'),
  registry: ensure(z.any(), (value) => typeof value === 'string' && isHttpUrl(value), 'invalid_format'),
});

const artifactVariants = z.discriminatedUnion('kind', [containerArtifact, npmArtifact]);

function toArtifact(input: z.infer<typeof artifactVariants>): ReleaseArtifact {
  const timeout = input.timeout_minutes as number | undefined;
  const timeoutFields = timeout === undefined ? {} : { timeoutMinutes: timeout };
  if (input.kind === 'container') {
    const forms = input.tag_forms as string[] | undefined;
    if (forms === undefined) return { kind: 'container', image: input.image, ...timeoutFields };
    return { kind: 'container', image: input.image, tagForms: forms, ...timeoutFields };
  }
  return { kind: 'npm', package: input.package, registry: input.registry as string, ...timeoutFields };
}

const artifactDecoder = decodeWith(plainObject.pipe(artifactHead).pipe(artifactVariants).transform(toArtifact));

const decodeReleaseArtifact: Decoder<ReleaseArtifact | undefined> = (value) => {
  if (value === undefined) return { ok: true, value };
  return artifactDecoder(value);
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

// A deployment's file is checked for every type, so any non-string is reported as invalid_format, as before.
function releaseDeploymentDecoder(isRepositoryKey: (key: string) => boolean): Decoder<ReleaseDeployment | undefined> {
  const deploymentSchema = plainObject.pipe(
    z.object({
      repository: ensure(z.any(), (value) => typeof value === 'string' && isRepositoryKey(value), 'invalid_format'),
      file: ensure(z.any(), (value) => typeof value === 'string' && isSafeRelativeFile(value), 'invalid_format'),
      pin_pattern: ensure(z.string(), isNonBlank, 'invalid_type'),
    }),
  );
  const decodeDeployment = decodeWith(
    deploymentSchema.transform((input) => ({
      repository: input.repository as string,
      file: input.file as string,
      pinPattern: input.pin_pattern,
    })),
  );
  return (value) => {
    if (value === undefined) return { ok: true, value };
    return decodeDeployment(value);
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
