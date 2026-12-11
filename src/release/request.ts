import { type Decoder, decodeIssue } from '../utils/decoder.ts';

export type BumpKind = 'patch' | 'minor' | 'major' | 'rc' | 'final';

export type ReleaseRequest = { kind: 'bump'; bump: BumpKind } | { kind: 'version'; version: string };

export type RequestResult =
  | { ok: true; request: ReleaseRequest; source: 'title' | 'body' }
  | { ok: false; error: string };

type BodyRequest = { request: ReleaseRequest; line: number };
type FieldError = { error: string };

// \d+\.\d+\.\d+ optionally followed by - and characters from [0-9A-Za-z.-]
const VERSION_TOKEN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const BUMP_WORDS: readonly BumpKind[] = ['patch', 'minor', 'major', 'rc', 'final'];

function bumpFromWord(word: string): BumpKind | undefined {
  const normalized = word.toLowerCase();
  return BUMP_WORDS.find((bump) => bump === normalized);
}

function stripLeadingV(value: string): string {
  return value.startsWith('v') ? value.slice(1) : value;
}

function isVersionToken(value: string): boolean {
  return VERSION_TOKEN.test(value);
}

function requestText(request: ReleaseRequest): string {
  if (request.kind === 'bump') return `release ${request.bump}`;
  return 'version request';
}

function sameRequest(a: ReleaseRequest, b: ReleaseRequest): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'bump') {
    return b.kind === 'bump' && a.bump === b.bump;
  }
  return b.kind === 'version' && a.version === b.version;
}

function normalizeLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

// Parse a single clear request line, e.g. `minor`, `release minor`, `release 1.4.0`.
function parseClearRequestLine(line: string): ReleaseRequest | undefined {
  const normalized = normalizeLine(line);
  const withoutDot = normalized.endsWith('.') ? normalized.slice(0, -1) : normalized;
  const lower = withoutDot.toLowerCase();

  const bump = bumpFromWord(lower);
  if (bump !== undefined) return { kind: 'bump', bump };

  if (lower.startsWith('release ')) {
    const rest = lower.slice('release '.length);
    const releaseBump = bumpFromWord(rest);
    if (releaseBump !== undefined) return { kind: 'bump', bump: releaseBump };
  }

  if (lower.startsWith('bump ')) {
    const rest = lower.slice('bump '.length);
    const bumpBump = bumpFromWord(rest);
    if (bumpBump !== undefined) return { kind: 'bump', bump: bumpBump };
  }

  if (lower.endsWith(' release')) {
    const prefix = lower.slice(0, -' release'.length);
    const releaseBump = bumpFromWord(prefix);
    if (releaseBump !== undefined) return { kind: 'bump', bump: releaseBump };
  }

  if (lower.startsWith('release ')) {
    const rest = withoutDot.slice('release '.length);
    const restLower = rest.toLowerCase();
    const candidate = restLower.startsWith('v') ? rest.slice(1) : rest;
    if (candidate !== '' && isVersionToken(candidate)) {
      return { kind: 'version', version: candidate };
    }
  }

  return undefined;
}

// Parse a field line such as `version: 1.4.0`, `* bump: \`minor\`` or `- bump = patch`.
function parseFieldLine(line: string): ReleaseRequest | FieldError | undefined {
  let value = line.trim();
  if (value.startsWith('- ')) value = value.slice(2);
  else if (value.startsWith('* ')) value = value.slice(2);

  const match = value.match(/^(version|bump)\s*[:=]\s*(.*)$/i);
  if (!match) return undefined;

  const key = match[1].toLowerCase();
  let fieldValue = match[2].trim();

  if (fieldValue.startsWith('`') && fieldValue.endsWith('`') && fieldValue.length >= 2) {
    fieldValue = fieldValue.slice(1, -1).trim();
  }

  if (key === 'bump') {
    const bump = bumpFromWord(fieldValue);
    if (bump === undefined) {
      return {
        error: 'bump field: invalid value; ' + 'write bump: patch, minor, major, rc or final',
      };
    }
    return { kind: 'bump', bump };
  }

  const version = stripLeadingV(fieldValue);
  if (version === '') {
    return { error: 'version field is empty; write version: 1.4.0' };
  }

  return { kind: 'version', version };
}

function scanBody(body: string): { requests: BodyRequest[] } | { error: string } {
  const requests: BodyRequest[] = [];
  let inFence = false;
  for (const [index, rawLine] of body.split('\n').entries()) {
    if (rawLine.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (rawLine.startsWith('>')) continue;

    const request = parseClearRequestLine(rawLine);
    if (request !== undefined) {
      requests.push({ request, line: index + 1 });
      continue;
    }

    const field = parseFieldLine(rawLine);
    if (field !== undefined && 'error' in field) {
      return { error: field.error };
    }
    if (field !== undefined) {
      requests.push({ request: field, line: index + 1 });
    }
  }
  return { requests };
}

type RequestText = { title: string; body: string };

export const decodeReleaseRequestText: Decoder<RequestText> = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return decodeIssue('invalid_type');
  const text = value as Record<string, unknown>;
  if (typeof text.title !== 'string') return decodeIssue('invalid_type', ['title']);
  if (typeof text.body !== 'string') return decodeIssue('invalid_type', ['body']);
  return { ok: true, value: { title: text.title, body: text.body } };
};

export function parseReleaseRequest(title: string, body: string): RequestResult {
  const input = decodeReleaseRequestText({ title, body });
  if (!input.ok) {
    const field = input.issues[0]?.path[0] === 'body' ? 'body' : 'title';
    return { ok: false, error: `${field} must be a string; provide the ticket ${field} as text` };
  }

  const titleRequest = parseClearRequestLine(input.value.title);
  if (titleRequest !== undefined) {
    return { ok: true, request: titleRequest, source: 'title' };
  }

  const scanned = scanBody(input.value.body);
  if ('error' in scanned) {
    return { ok: false, error: scanned.error };
  }

  const requests = scanned.requests;
  if (requests.length === 0) {
    return {
      ok: false,
      error: 'ticket needs a clear request such as `release minor` or `version: 1.4.0`',
    };
  }

  const unique: BodyRequest[] = [];
  for (const entry of requests) {
    if (!unique.some(({ request }) => sameRequest(request, entry.request))) {
      unique.push(entry);
    }
  }

  if (unique.length > 1) {
    return {
      ok: false,
      error:
        'requests conflict: ' +
        unique.map(({ request, line }) => `${requestText(request)} on line ${line}`).join(', ') +
        '; write one clear request such as `release minor` or `version: 1.4.0`',
    };
  }

  return { ok: true, request: unique[0].request, source: 'body' };
}
