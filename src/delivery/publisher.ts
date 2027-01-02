// Stage one of the Git delivery publisher (ticket #1612): a tested component, NOT wired into the dispatcher.
// Nothing in the runtime calls it yet, there is no setting for it, and it changes nothing when the service runs.
// ForgeHands would own branch, base check, commit, push and draft pull request for ordinary work once it is wired.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { DryLog } from '../dry.ts';
import type { Forge } from '../types/forge.ts';
import type { Json, Logger } from '../types.ts';
import {
  applyToTree,
  commitTree,
  type DeliveryRemote,
  type GitContext,
  type GitRunner,
  fetchCommit,
  initRepository,
  pushNewBranch,
  rawChanges,
  readCommit,
  remoteContext,
  spawnGit,
} from './git.ts';
import { type DeliveryPatchPolicy, type PatchEntry, parseDeliveryPatch } from './patch.ts';

/** What the trusted caller (the attempt's ledger entry, never the worker) says this delivery is for. */
export interface DeliveryBinding {
  repository: string;
  ticket: number;
  attemptId: string;
  baseBranch: string;
  /** The exact base commit the worker started from. A moved base is a stale delivery, not a rebase. */
  baseSha: string;
}

/** What the worker returns: the binding it was given, the title and a bounded patch with its digest. */
export interface DeliveryArtifact extends DeliveryBinding {
  title: string;
  patch: string;
  patchSha256: string;
}

export type DeliveryOutcome =
  | { status: 'published'; branch: string; commit: string; pullNumber: number }
  | { status: 'already_published'; branch: string; commit: string; pullNumber: number; pullState: string }
  | { status: 'dry_run'; branch: string; commit: string }
  /** Nothing is wrong with the artifact. A later attempt may succeed after the forge has settled or a human has looked. */
  | { status: 'held'; reason: string }
  /** The artifact itself is not acceptable. Retrying it cannot help. */
  | { status: 'rejected'; reason: string };

/** The forge calls the publisher needs. Each is a Forge method, so DRY_RUN and the forge's own checks apply. */
export type DeliveryForge = Pick<Forge, 'branchTip' | 'pullsByHead' | 'createPull'>;

export interface DeliveryPublisherDeps {
  forge: DeliveryForge;
  remote: DeliveryRemote;
  /** Operator-owned scope and size limits. They never come from the artifact. */
  policy: DeliveryPatchPolicy;
  /** DRY_RUN: every write is logged instead. Reads and the local commit still happen. */
  dryRun: boolean;
  dryLog: Pick<DryLog, 'record'>;
  logger?: Pick<Logger, 'error'>;
  git?: GitRunner;
  /** Where the temporary repository is made. Defaults to the system temporary directory. */
  tmpRoot?: string;
}

const sha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const repositoryName = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const attemptName = /^[a-z0-9][a-z0-9-]{0,39}$/;
const baseName = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const titleText = /^[^\x00-\x1f\x7f]{1,200}$/;
// The title ends up in a commit message and a pull request title, where the forge acts on issue references
// ("closes #12"), on links to issues and on mentions. A worker could close another ticket or call a person with them.
const titleReference = /[#!]\d|:\/\/|@[\p{L}\p{N}_]/u;
const token = /^[\x21-\x7e]{1,512}$/;

/** The branch of one attempt. Its name depends on the attempt, so a repeated event finds the same branch. */
export function deliveryBranch(binding: Pick<DeliveryBinding, 'ticket' | 'attemptId'>): string {
  return 'ai/delivery-' + binding.ticket + '-' + binding.attemptId;
}

export function createDeliveryPublisher(deps: DeliveryPublisherDeps) {
  validateRemote(deps.remote);
  const run = deps.git ?? spawnGit;
  const tmpRoot = deps.tmpRoot ?? tmpdir();
  // Two publishes of one attempt in this process run one after the other, so the second reads what the first wrote.
  const locks = new Map<string, Promise<unknown>>();

  async function publish(binding: DeliveryBinding, artifact: DeliveryArtifact): Promise<DeliveryOutcome> {
    const checked = checkArtifact(binding, artifact, deps.policy);
    if (checked.status === 'rejected') return checked;
    const key = binding.repository + '\n' + binding.ticket + '\n' + binding.attemptId;
    const previous = locks.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => deliver(binding, artifact, checked.entries));
    locks.set(key, current);
    try {
      return await current;
    } finally {
      if (locks.get(key) === current) locks.delete(key);
    }
  }

  async function deliver(
    binding: DeliveryBinding,
    artifact: DeliveryArtifact,
    entries: PatchEntry[],
  ): Promise<DeliveryOutcome> {
    const branch = deliveryBranch(binding);
    let scratch: string | undefined;
    try {
      scratch = await mkdtemp(join(tmpRoot, 'forgehands-delivery-'));
      const repo = join(scratch, 'repo');
      const home = join(scratch, 'home');
      await mkdir(repo);
      await mkdir(home);
      const ctx: GitContext = { repo, home, run, ...remoteContext(deps.remote) };
      return await deliverIn(ctx, binding, artifact, entries, branch, scratch);
    } catch {
      // Nothing from the error is kept: it may contain a token or a path.
      return held(binding, 'delivery_unexpected_failure');
    } finally {
      if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function deliverIn(
    ctx: GitContext,
    binding: DeliveryBinding,
    artifact: DeliveryArtifact,
    entries: PatchEntry[],
    branch: string,
    scratch: string,
  ): Promise<DeliveryOutcome> {
    const { repository, baseBranch, baseSha } = binding;
    if (!(await initRepository(ctx))) return held(binding, 'git_unavailable');

    // A base that moved before we started is stale: the worker's patch was made for another tree.
    const base = await readTip(deps.forge, repository, baseBranch);
    if (base === 'unavailable') return held(binding, 'forge_unavailable');
    if (base !== baseSha) return held(binding, base === null ? 'base_missing' : 'base_stale');

    if (!(await fetchCommit(ctx, baseSha))) return held(binding, 'git_unavailable');
    const expectedTree = await applyToTree(ctx, baseSha, artifact.patch, join(scratch, 'index'));
    if (expectedTree === null) return rejected('patch_does_not_apply');
    // The raw diff of the result must be exactly the entries the patch declared: no extra path, no other mode.
    if (!(await diffMatches(ctx, baseSha, expectedTree, entries))) return rejected('patch_diff_mismatch');
    const message = artifact.title + '\n\nTicket #' + binding.ticket + ', attempt ' + binding.attemptId + '.';
    const localCommit = await commitTree(ctx, expectedTree, baseSha, message);
    if (localCommit === null) return held(binding, 'git_unavailable');

    // The branch may already hold this attempt from an earlier call. Only its exact content counts; other content holds.
    const tip = await readTip(deps.forge, repository, branch);
    if (tip === 'unavailable') return held(binding, 'forge_unavailable');
    let commit = localCommit;
    let pushed = false;
    if (tip !== null) {
      const existing = (await fetchCommit(ctx, tip)) ? await readCommit(ctx, tip) : null;
      if (
        !existing ||
        existing.tree !== expectedTree ||
        existing.parents.length !== 1 ||
        existing.parents[0] !== baseSha
      )
        return held(binding, 'branch_exists_other_content');
      commit = tip;
      pushed = true;
    }

    const pulls = await readPulls(deps.forge, repository, branch);
    if (pulls === 'unavailable') return held(binding, 'forge_unavailable');
    if (pulls.length > 1) return held(binding, 'pull_conflict');
    if (pulls.length === 1) {
      const pull = pulls[0];
      if (!pushed) return held(binding, 'pull_without_branch');
      if (pull.headSha !== commit || pull.base !== baseBranch) return held(binding, 'pull_head_mismatch');
      return { status: 'already_published', branch, commit, pullNumber: pull.number, pullState: pull.state };
    }

    if (deps.dryRun) {
      // The would-be writes are logged without their token, and the outcome reports what would have been written.
      if (!pushed) deps.dryLog.record(repository, 'PUSH', 'refs/heads/' + branch, { commit });
      deps.dryLog.record(repository, 'POST', '/pulls', { head: branch, base: baseBranch });
      return { status: 'dry_run', branch, commit };
    }

    if (!pushed) {
      // The base is read again just before the only push. A base that moved is stale, even if the window was short.
      const again = await readTip(deps.forge, repository, baseBranch);
      if (again !== baseSha) return held(binding, again === 'unavailable' ? 'forge_unavailable' : 'base_stale');
      // A failed push can still have landed: the remote is read before anything else is tried.
      await pushNewBranch(ctx, commit, branch);
      const landed = await readTip(deps.forge, repository, branch);
      if (landed === 'unavailable') return held(binding, 'forge_unavailable');
      if (landed !== commit) return held(binding, landed === null ? 'push_failed' : 'branch_exists_other_content');
    }

    if (!deps.forge.createPull) return held(binding, 'forge_cannot_open_pull');
    const title = 'WIP: ' + artifact.title;
    const body =
      'Delivery of ticket #' +
      binding.ticket +
      ' (attempt ' +
      binding.attemptId +
      ') onto `' +
      baseBranch +
      '` at `' +
      baseSha +
      '`.\n\nCommit `' +
      commit +
      '`.\n\nReview this draft and its checks before merging.';
    try {
      await deps.forge.createPull(repository, { head: branch, base: baseBranch, title, body });
    } catch {
      // The create may have landed before the error. The pull requests are read again below and never created blind.
    }
    const after = await readPulls(deps.forge, repository, branch);
    if (after === 'unavailable') return held(binding, 'forge_unavailable');
    if (after.length !== 1 || after[0].headSha !== commit || after[0].base !== baseBranch)
      return held(binding, after.length > 1 ? 'pull_conflict' : 'pull_unverified');
    return { status: 'published', branch, commit, pullNumber: after[0].number };
  }

  async function diffMatches(ctx: GitContext, baseSha: string, tree: string, entries: PatchEntry[]): Promise<boolean> {
    const baseTree = await readCommit(ctx, baseSha).then((found) => found?.tree ?? null);
    if (baseTree === null) return false;
    const changes = await rawChanges(ctx, baseTree, tree);
    if (changes === null || changes.size !== entries.length) return false;
    for (const entry of entries) {
      const change = changes.get(entry.path);
      if (!change || change.status !== entry.status) return false;
      // Only plain files may appear: a symlink (120000) or a submodule (160000) on either side is refused.
      const modes = [change.oldMode, change.newMode].filter((mode) => mode !== '000000');
      if (!modes.every((mode) => mode === '100644' || mode === '100755')) return false;
      if (change.status === 'A' && entry.mode !== undefined && change.newMode !== entry.mode) return false;
      if (change.status === 'D' && entry.mode !== undefined && change.oldMode !== entry.mode) return false;
      if (change.status === 'M' && change.oldMode !== change.newMode) return false;
    }
    return true;
  }

  function held(binding: DeliveryBinding, reason: string): DeliveryOutcome {
    deps.logger?.error('delivery held', binding.repository, binding.ticket, reason);
    return { status: 'held', reason };
  }

  function rejected(reason: string): DeliveryOutcome {
    deps.logger?.error('delivery rejected', reason);
    return { status: 'rejected', reason };
  }

  return { publish };
}

/**
 * The tip of a branch, null when the branch is absent, or 'unavailable' when the forge did not answer.
 * Forgejo reports a missing branch as HTTP 404 instead of null, so that answer is read as absent.
 */
async function readTip(
  forge: DeliveryForge,
  repository: string,
  branch: string,
): Promise<string | null | 'unavailable'> {
  try {
    const tip = await forge.branchTip(repository, branch);
    if (tip === null) return null;
    return sha(tip) ? tip : 'unavailable';
  } catch (error) {
    return error instanceof Error && /HTTP 404\b/.test(error.message) ? null : 'unavailable';
  }
}

interface PullRow {
  number: number;
  state: string;
  headSha: string;
  base: string;
}

/** Every pull request whose head is the branch, read as the forge sends them. A row that does not have the expected shape is unavailable. */
async function readPulls(forge: DeliveryForge, repository: string, branch: string): Promise<PullRow[] | 'unavailable'> {
  if (!forge.pullsByHead) return 'unavailable';
  let rows: unknown;
  try {
    rows = await forge.pullsByHead(repository, branch);
  } catch {
    return 'unavailable';
  }
  if (!Array.isArray(rows)) return 'unavailable';
  const pulls: PullRow[] = [];
  for (const row of rows as Json[]) {
    const number = row?.number;
    const state = row?.state;
    const head = row?.head;
    const base = row?.base?.ref;
    if (
      !Number.isSafeInteger(number) ||
      number < 1 ||
      typeof state !== 'string' ||
      head?.ref !== branch ||
      typeof base !== 'string' ||
      typeof head.sha !== 'string'
    )
      return 'unavailable';
    pulls.push({ number, state, headSha: head.sha, base });
  }
  return pulls;
}

function validateRemote(remote: DeliveryRemote): void {
  if (remote.kind === 'local') {
    if (!isAbsolute(remote.directory)) throw new Error('invalid delivery remote');
    return;
  }
  const origin = URL.parse(remote.origin);
  if (
    origin?.protocol !== 'https:' ||
    origin.pathname !== '/' ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !repositoryName.test(remote.repository) ||
    !token.test(remote.token)
  )
    throw new Error('invalid delivery remote');
}

/** Checks the identity, the base, the title, the digest and the patch. Returns the parsed entries when all pass. */
function checkArtifact(
  binding: DeliveryBinding,
  artifact: DeliveryArtifact,
  policy: DeliveryPatchPolicy,
): { status: 'checked'; entries: PatchEntry[] } | { status: 'rejected'; reason: string } {
  const bound =
    repositoryName.test(binding.repository) &&
    Number.isSafeInteger(binding.ticket) &&
    binding.ticket > 0 &&
    attemptName.test(binding.attemptId) &&
    baseName.test(binding.baseBranch) &&
    !binding.baseBranch.includes('..') &&
    sha(binding.baseSha);
  if (!bound) return { status: 'rejected', reason: 'binding_invalid' };
  if (
    artifact.repository !== binding.repository ||
    artifact.ticket !== binding.ticket ||
    artifact.attemptId !== binding.attemptId ||
    artifact.baseBranch !== binding.baseBranch ||
    artifact.baseSha !== binding.baseSha
  )
    return { status: 'rejected', reason: 'artifact_identity_mismatch' };
  if (typeof artifact.title !== 'string' || !titleText.test(artifact.title) || titleReference.test(artifact.title))
    return { status: 'rejected', reason: 'title_invalid' };
  if (typeof artifact.patch !== 'string') return { status: 'rejected', reason: 'patch_empty_or_preamble' };
  const digest = createHash('sha256').update(artifact.patch).digest('hex');
  if (digest !== artifact.patchSha256) return { status: 'rejected', reason: 'patch_digest_mismatch' };
  const parsed = parseDeliveryPatch(artifact.patch, policy);
  if (parsed.status === 'rejected') return parsed;
  return { status: 'checked', entries: parsed.entries };
}
