// Checkpoints of the audit chain (#1621): the newest link, kept in a git repository outside the ledger. The service writes them
// (agent/audit-anchor.ts) and tools/verify-audit.ts compares a ledger with them, so both use this one format.
import { isExactDigest } from '../utils/redact.ts';
import { isRecord } from '../utils/records.ts';
import type { AuditSnapshot } from './audit.ts';

export const CHECKPOINT_DIRECTORY = 'anchors';
const CHECKPOINT_VERSION = 1;
const CHECKPOINT_PATH = /^anchors\/\d{12,16}\.json$/;

/** One link of the chain and nothing else: no repository, no actor, no time and no event content leaves the ledger with it. */
export interface AuditCheckpoint {
  sequence: number;
  chainHash: string;
}

/** The newest linked record of the committed timeline, or null while nothing is chained. */
export function newestCheckpoint({ events }: AuditSnapshot): AuditCheckpoint | null {
  const last = events.findLast(({ chainHash }) => chainHash !== undefined);
  return last?.chainHash === undefined ? null : { sequence: last.sequence, chainHash: last.chainHash };
}

// One file per checkpoint, so a correct history only ever adds files and any other change in it is evidence.
export const checkpointPath = (sequence: number): string =>
  CHECKPOINT_DIRECTORY + '/' + String(sequence).padStart(12, '0') + '.json';

export function checkpointText({ sequence, chainHash }: AuditCheckpoint): string {
  return JSON.stringify({ version: CHECKPOINT_VERSION, sequence, chainHash }, null, 2) + '\n';
}

/** The checkpoint a file holds, or null when it is not one this version wrote under this path. */
export function parseCheckpoint(path: string, text: string): AuditCheckpoint | null {
  if (!CHECKPOINT_PATH.test(path)) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== CHECKPOINT_VERSION) return null;
  const { sequence, chainHash } = value;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return null;
  if (!isExactDigest(chainHash) || checkpointPath(sequence) !== path) return null;
  return { sequence, chainHash };
}

/** `anchor_ahead`: the ledger ends before it. `anchor_missing_record`: its record is gone. `anchor_mismatch`: its record is another one. */
export type AnchorProblemCode = 'anchor_ahead' | 'anchor_missing_record' | 'anchor_mismatch';

export interface AnchorComparison {
  problems: { code: AnchorProblemCode; sequence: number }[];
  /** Checkpoints compared with a retained record. */
  checked: number;
  /** Checkpoints older than the first retained record: retention removed what they cover, so they prove nothing about this file. */
  beforeLedger: number;
  /** The newest record a checkpoint confirms. With an unbroken chain it confirms every retained record before it too. */
  anchoredThrough: number | null;
  /** Linked records after that one. Nothing outside the ledger confirms them yet. */
  unanchoredEvents: number;
}

export function compareCheckpoints(snapshot: AuditSnapshot, checkpoints: readonly AuditCheckpoint[]): AnchorComparison {
  const { events, highWaterSequence } = snapshot;
  const records = new Map(events.map((event) => [event.sequence, event]));
  const first = events.at(0)?.sequence ?? highWaterSequence + 1;
  const last = Math.max(highWaterSequence, events.at(-1)?.sequence ?? 0);
  const result: AnchorComparison = {
    problems: [],
    checked: 0,
    beforeLedger: 0,
    anchoredThrough: null,
    unanchoredEvents: 0,
  };
  for (const { sequence, chainHash } of checkpoints) {
    if (sequence > last) {
      result.problems.push({ code: 'anchor_ahead', sequence });
      continue;
    }
    if (sequence < first) {
      result.beforeLedger += 1;
      continue;
    }
    result.checked += 1;
    const record = records.get(sequence);
    if (!record) result.problems.push({ code: 'anchor_missing_record', sequence });
    else if (record.chainHash !== chainHash) result.problems.push({ code: 'anchor_mismatch', sequence });
    else result.anchoredThrough = Math.max(result.anchoredThrough ?? 0, sequence);
  }
  const through = result.anchoredThrough ?? 0;
  result.unanchoredEvents = events.filter((e) => e.chainHash !== undefined && e.sequence > through).length;
  return result;
}
