import type { assessReleaseMerge } from './merge-evidence.ts';

type GateResult = ReturnType<typeof assessReleaseMerge>;
export type VerifiedRelease = Extract<GateResult, { status: 'verified' }>;

type TagObservation = { kind: 'absent' } | { kind: 'present'; commitSha: string } | { kind: 'unknown' };

export interface PipelineTags {
  // Read the peeled commit from the primary forge. Transport errors are not absence.
  observe(repository: string, tag: string): Promise<TagObservation>;
  // Must create a new ref or fail. Never force, delete, or update an existing ref.
  create(repository: string, tag: string, commitSha: string): Promise<void>;
}

type TagResult =
  | { status: 'tagged' | 'already_tagged'; release: VerifiedRelease }
  | { status: 'blocked'; reason: 'release_gate_closed' | 'tag_conflict' | 'tag_unverified' };

export async function commitReleaseTag(gate: GateResult, tags: PipelineTags): Promise<TagResult> {
  if (gate.status !== 'verified') return { status: 'blocked', reason: 'release_gate_closed' };
  const { repository, tag, commitSha } = gate;
  const observe = () => tags.observe(repository, tag).catch((): TagObservation => ({ kind: 'unknown' }));
  const before = await observe();
  if (before.kind === 'unknown') return { status: 'blocked', reason: 'tag_unverified' };
  if (before.kind === 'present') {
    return before.commitSha === commitSha
      ? { status: 'already_tagged', release: gate }
      : { status: 'blocked', reason: 'tag_conflict' };
  }

  // A timeout may already have committed the write. Never retry a creation without reading the ref.
  let acknowledged = true;
  try {
    await tags.create(repository, tag, commitSha);
  } catch {
    acknowledged = false;
  }
  const after = await observe();
  if (after.kind !== 'present') return { status: 'blocked', reason: 'tag_unverified' };
  if (after.commitSha !== commitSha) return { status: 'blocked', reason: 'tag_conflict' };
  return { status: acknowledged ? 'tagged' : 'already_tagged', release: gate };
}
