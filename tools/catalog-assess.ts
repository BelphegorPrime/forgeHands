import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { assessReviewedCatalogPair, type VerifiedCatalogReview } from '../src/catalog/review.ts';

const LIMIT = 128 * 1024;
type Capture = Parameters<typeof assessReviewedCatalogPair>[0];
type Captured = Extract<Capture, { kind: 'captured' }>;
type ReviewFact = VerifiedCatalogReview['facts'][number];

function readLocalJson(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LIMIT) throw new Error('not a bounded regular file');
    const data = Buffer.alloc(LIMIT + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (n === 0) break;
      used += n;
    }
    if (used > LIMIT) throw new Error('input too large');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, used)));
  } finally {
    closeSync(fd);
  }
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(v);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const hex = (v: unknown, pattern: RegExp): v is string => typeof v === 'string' && pattern.test(v);
const digest = /^[a-f0-9]{64}$/;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const repository = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;

function result(v: unknown): Captured | null {
  if (
    !object(v) ||
    v.kind !== 'captured' ||
    !hex(v.repository, repository) ||
    !hex(v.head, sha) ||
    !hex(v.revision, digest) ||
    !Array.isArray(v.tickets) ||
    v.tickets.length !== 2
  )
    return null;
  const ticket = (t: unknown): Captured['tickets'][number] | null => {
    if (
      !object(t) ||
      !number(t.number) ||
      (t.forgeState !== 'open' && t.forgeState !== 'closed') ||
      !hex(t.digest, digest) ||
      !Array.isArray(t.commentIds) ||
      t.commentIds.length > 150 ||
      !t.commentIds.every(number) ||
      new Set(t.commentIds).size !== t.commentIds.length
    )
      return null;
    return { number: t.number, forgeState: t.forgeState, digest: t.digest, commentIds: t.commentIds };
  };
  const a = ticket(v.tickets[0]),
    b = ticket(v.tickets[1]);
  return a && b && a.number !== b.number
    ? { kind: 'captured', repository: v.repository, head: v.head, revision: v.revision, tickets: [a, b] }
    : null;
}

function readFact(v: unknown): ReviewFact | null {
  if (!object(v) || !object(v.fact) || !object(v.source) || !id(v.fact.id) || !number(v.fact.ticket)) return null;
  const f = v.fact,
    s = v.source;
  let source: ReviewFact['source'];
  if (s.kind === 'issue' && number(s.ticket)) source = { kind: 'issue', ticket: s.ticket };
  else if (s.kind === 'comment' && number(s.ticket) && number(s.commentId))
    source = { kind: 'comment', ticket: s.ticket, commentId: s.commentId };
  else if (s.kind === 'git-head' && hex(s.commit, sha)) source = { kind: 'git-head', commit: s.commit };
  else return null;
  const common = { id: v.fact.id, ticket: v.fact.ticket };
  if (f.kind === 'criterion-met' || f.kind === 'criterion-missing')
    return id(f.criterion) ? { source, fact: { ...common, kind: f.kind, criterion: f.criterion } } : null;
  if (f.kind === 'accepted-replacement')
    return id(f.criterion) && number(f.replacement)
      ? { source, fact: { ...common, kind: f.kind, criterion: f.criterion, replacement: f.replacement } }
      : null;
  if (f.kind === 'confirmed-duplicate' || f.kind === 'confirmed-complement')
    return number(f.related) ? { source, fact: { ...common, kind: f.kind, related: f.related } } : null;
  return f.kind === 'work-started' ? { source, fact: { ...common, kind: f.kind } } : null;
}

function review(v: unknown): VerifiedCatalogReview | null {
  if (
    !object(v) ||
    !hex(v.repository, repository) ||
    !hex(v.revision, digest) ||
    !Array.isArray(v.criteria) ||
    v.criteria.length !== 2 ||
    !Array.isArray(v.facts) ||
    v.facts.length > 256
  )
    return null;
  const criteria: VerifiedCatalogReview['criteria'][number][] = [];
  for (const c of v.criteria) {
    if (!object(c) || !number(c.ticket) || !Array.isArray(c.ids) || c.ids.length > 64 || !c.ids.every(id)) return null;
    criteria.push({ ticket: c.ticket, ids: c.ids });
  }
  const facts: ReviewFact[] = [];
  for (const row of v.facts) {
    const fact = readFact(row);
    if (!fact) return null;
    facts.push(fact);
  }
  return { repository: v.repository, revision: v.revision, criteria, facts };
}

function main(args: string[]): number {
  if (args.length !== 2) {
    process.stderr.write('Usage: node tools/catalog-assess.ts TRUSTED_CAPTURE_AND_REVIEW.json SUGGESTION.json\n');
    return 2;
  }
  try {
    const packet = readLocalJson(args[0]);
    if (!object(packet) || packet.version !== 1) throw new Error('invalid packet');
    const initial = result(packet.initial),
      reobserved = result(packet.reobserved),
      verified = review(packet.review);
    if (!initial || !reobserved || !verified) throw new Error('invalid evidence');
    const value = assessReviewedCatalogPair(initial, reobserved, verified, readLocalJson(args[1]));
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
    return value.kind === 'supported' ? 0 : 1;
  } catch {
    process.stderr.write(
      'Invalid catalog inputs: expected bounded local JSON files with a version 1 evidence packet.\n',
    );
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
