import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { agentBranch } from '../../utils/bot-rules.ts';
import { decodeRecord } from '../../utils/decoder.ts';
import { forwardConfirmedHotfix } from './forward-handoff.ts';
import { storedHotfixForPull } from './worker.ts';

type Handoff = Parameters<typeof forwardConfirmedHotfix>[0];
type Evidence = Handoff['releaseEvidence'];
type Approval = Evidence['approval'];
type Check = Evidence['required'][number];
type Observation = Evidence['checks'][number];
type Context = Omit<Handoff, 'directory' | 'writer' | 'releaseEvidence' | 'forge'> & {
  settlementsDirectory: string;
  operator: string;
  required: Evidence['required'];
  forge: Pick<Handoff['forge'], 'getPull' | 'branchTip'>;
  /** Trusted adapter reads the complete named checks of this exact merged commit, not a PR verdict. */
  readChecks(repository: string, commitSha: string): Promise<unknown>;
};

const maxBytes = 8192;
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const unavailable = () => blocked('hotfix_settlement_unavailable');
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const oid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && /[1-9a-f]/.test(value);
const field = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x20-\x7e]{1,128}$/.test(value) && value === value.trim();
const keyOf = ({ source, name }: Check) => JSON.stringify([source, name]);

function approvalOf(context: Context, value: unknown): { approval: Approval; tag: string } | null {
  const decoded = decodeRecord(value);
  if (!decoded.ok) return null;
  const { repository, issue, pullNumber } = context;
  const { confirmed, confirmedBy, releaseBranch, releaseBaseSha, headSha, mergeSha } = decoded.value;
  const binding = storedHotfixForPull(context.ledger.list(), repository, agentBranch(issue));
  if (
    !binding ||
    decoded.value.repository !== repository ||
    decoded.value.issue !== issue ||
    decoded.value.pullNumber !== pullNumber ||
    confirmed !== true ||
    typeof confirmedBy !== 'string' ||
    confirmedBy.toLowerCase() !== context.operator ||
    releaseBranch !== binding.branch ||
    releaseBaseSha !== binding.baseSha ||
    !oid(headSha) ||
    !oid(mergeSha)
  )
    return null;
  return {
    tag: 'v' + binding.nextVersion,
    approval: {
      repository,
      issue,
      pullNumber,
      releaseBranch: binding.branch,
      releaseBaseSha: binding.baseSha,
      headSha,
      mergeSha,
      confirmed: true,
      confirmedBy: context.operator,
    },
  };
}

function requiredOf(value: unknown): Check[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) return null;
  const keys = new Map<string, Check>();
  for (const raw of value) {
    const row = decodeRecord(raw);
    if (!row.ok || !field(row.value.source) || !field(row.value.name)) return null;
    const check = { source: row.value.source, name: row.value.name };
    if (keys.has(keyOf(check))) return null;
    keys.set(keyOf(check), check);
  }
  return [...keys.keys()].sort().map((key) => keys.get(key)!);
}

function observationsOf(value: unknown, required: Check[], commitSha: string): Observation[] | null {
  if (!Array.isArray(value) || value.length > 250) return null;
  const observations: Observation[] = [];
  for (const check of required) {
    const matches = value.filter((raw) => {
      const row = decodeRecord(raw);
      return row.ok && row.value.source === check.source && row.value.name === check.name;
    });
    if (matches.length !== 1 || matches[0].commitSha !== commitSha || matches[0].conclusion !== 'success') return null;
    observations.push({ ...check, commitSha, conclusion: 'success' });
  }
  return observations;
}

function allowed(input: Context) {
  return (
    input.enabled === true &&
    input.dryRun === false &&
    isAbsolute(input.settlementsDirectory) &&
    /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(input.repository) &&
    /^[a-z0-9_.-]+$/.test(input.operator) &&
    positive(input.issue) &&
    positive(input.pullNumber)
  );
}

function slotOf(input: Context) {
  return join(
    input.settlementsDirectory,
    createHash('sha256')
      .update(JSON.stringify([input.repository, input.issue, input.pullNumber]))
      .digest('hex') + '.json',
  );
}

async function privateDir(path: string) {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if ((await dir.stat()).mode & 0o077) throw new Error('not private');
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

async function readSlot(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.mode & 0o077 || info.size > maxBytes) throw new Error('invalid settlement');
    const data = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== info.size || bytesRead > maxBytes) throw new Error('settlement changed');
    return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

function serialize(approval: Approval, tag: string, required: Check[], checks: Observation[]) {
  return JSON.stringify({ version: 1, kind: 'hotfix-forward-settlement', approval, tag, required, checks }) + '\n';
}

/** The approval comes from a separately authenticated operator path, never a PR author, body, webhook, or CI check. */
export async function recordConfirmedHotfixSettlement(
  input: Context & {
    readOperatorApproval(repository: string, issue: number, pullNumber: number): Promise<unknown>;
  },
) {
  if (!allowed(input)) return blocked('hotfix_settlement_not_enabled');
  try {
    const approved = approvalOf(
      input,
      await input.readOperatorApproval(input.repository, input.issue, input.pullNumber),
    );
    if (!approved) return blocked('hotfix_settlement_approval_unverified');
    const { approval, tag } = approved;
    const required = requiredOf(input.required);
    if (!required) return blocked('hotfix_settlement_ci_policy_invalid');
    const pull = await input.forge.getPull(input.repository, input.pullNumber);
    if (
      pull?.number !== input.pullNumber ||
      pull.state !== 'closed' ||
      pull.merged !== true ||
      pull.head?.ref !== agentBranch(input.issue) ||
      pull.head?.repo?.full_name?.toLowerCase() !== input.repository ||
      pull.head?.sha !== approval.headSha ||
      pull.base?.ref !== approval.releaseBranch ||
      (Object.hasOwn(pull.base, 'repo') && pull.base.repo?.full_name?.toLowerCase() !== input.repository) ||
      pull.merge_commit_sha !== approval.mergeSha ||
      (await input.forge.branchTip(input.repository, approval.releaseBranch)) !== approval.mergeSha
    )
      return blocked('hotfix_settlement_merge_unverified');
    const checks = observationsOf(
      await input.readChecks(input.repository, approval.mergeSha),
      required,
      approval.mergeSha,
    );
    if (!checks) return blocked('hotfix_settlement_ci_not_green');
    const text = serialize(approval, tag, required, checks);
    if (Buffer.byteLength(text) > maxBytes) return unavailable();

    const dir = await privateDir(input.settlementsDirectory);
    const slot = slotOf(input);
    const temp = join(input.settlementsDirectory, '.' + randomUUID() + '.tmp');
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        // Link rather than rename so a competing settlement can never replace the first.
        await link(temp, slot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if ((await readSlot(slot)) !== text) return blocked('hotfix_settlement_conflict');
        await dir.sync();
        return { status: 'already_recorded' } as const;
      }
      await dir.sync();
      return { status: 'recorded' } as const;
    } finally {
      await unlink(temp).catch(() => undefined);
      await dir.close();
    }
  } catch {
    return unavailable();
  }
}

/** Require published stable evidence in addition to the pre-publication settlement before crossing the proposal gate. */
export async function forwardRecordedHotfix(
  input: Context &
    Pick<Handoff, 'directory' | 'writer' | 'forge'> & {
      /** Trusted reader verifies the actual non-draft release and peels its remote tag. A planned tag or target_commitish is not proof. */
      readPublishedPatch(repository: string, tag: string): Promise<unknown>;
    },
) {
  if (!allowed(input)) return blocked('hotfix_settlement_not_enabled');
  try {
    const dir = await privateDir(input.settlementsDirectory);
    let text: string;
    try {
      text = await readSlot(slotOf(input));
    } finally {
      await dir.close();
    }
    const row = decodeRecord(JSON.parse(text));
    if (!row.ok) return unavailable();
    const approved = approvalOf(input, row.value.approval);
    const required = requiredOf(input.required);
    if (!approved || !required) return unavailable();
    const { approval, tag } = approved;
    const saved = observationsOf(row.value.checks, required, approval.mergeSha);
    if (!saved || serialize(approval, tag, required, saved) !== text) return unavailable();
    const publication = decodeRecord(await input.readPublishedPatch(input.repository, tag));
    if (
      !publication.ok ||
      publication.value.repository !== input.repository ||
      publication.value.tag !== tag ||
      publication.value.commitSha !== approval.mergeSha ||
      publication.value.published !== true ||
      publication.value.draft !== false ||
      publication.value.prerelease !== false
    )
      return blocked('hotfix_settlement_patch_not_published');
    const checks = observationsOf(
      await input.readChecks(input.repository, approval.mergeSha),
      required,
      approval.mergeSha,
    );
    if (!checks) return blocked('hotfix_settlement_ci_not_green');
    return await forwardConfirmedHotfix({
      ...input,
      releaseEvidence: { operator: input.operator, approval, required, checks },
    });
  } catch {
    return unavailable();
  }
}
