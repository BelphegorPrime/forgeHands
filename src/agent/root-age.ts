// The oldest ticket of a job's `Part of #n` chain. The scheduler starts sub-issues of an old epic before a newer standalone ticket, so the
// chain is read once when the job is queued and the result is stored on the job.
import type { Forge } from '../forge/index.ts';
import type { Logger } from '../types.ts';

const PARENT = /^\s*Part of #(\d+)\b/im;
const MAX_DEPTH = 5;

export function parentOf(body: string | undefined): number | null {
  const match = PARENT.exec(body ?? '');
  const number = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

// Never throws: a failed read ends the walk and keeps what was found, because a wrong order is better than a ticket that cannot be queued.
export async function rootNumber(
  forge: Pick<Forge, 'getIssue'>,
  repository: string,
  number: number,
  body: string | undefined,
  logger: Logger,
): Promise<number> {
  const seen = new Set<number>([number]);
  let root = number;
  let text = body;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const parent = parentOf(text);
    if (parent === null || seen.has(parent)) break;
    seen.add(parent);
    root = Math.min(root, parent);
    try {
      text = (await forge.getIssue(repository, parent))?.body;
    } catch (error) {
      logger.error('could not read #' + parent + ' for the root of #' + number + ':', (error as Error)?.message);
      break;
    }
  }
  return root;
}
