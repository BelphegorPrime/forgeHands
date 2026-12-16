// The oldest ticket of a job's `Part of #n` chain. The scheduler starts sub-issues of an old epic before a newer standalone ticket, so the
// chain is read once when the job is queued and the result is stored on the job.
import type { Forge } from '../forge/index.ts';
import type { JobStore } from '../store/jobs.ts';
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

const SPLIT_COMMENT =
  /^ForgeHands: the run for (\S(?:.*\S)?) ended with "(max_iterations|stuck|timeout)", so the ticket is probably too big for one run\. It goes to the planner \((\S(?:.*\S)?)\) to be split into slices\.$/;

export async function splitDepth(
  forge: Pick<Forge, 'getIssue' | 'agentLogin' | 'listComments'>,
  jobs: Pick<JobStore, 'hasExhaustionSplit'>,
  repository: string,
  number: number,
  body: string | undefined,
  limit: number,
  logger: Logger,
): Promise<number> {
  const seen = new Set<number>([number]);
  let depth = 0;
  let text = body;
  let login: string | null = null;
  let identityRead = false;
  for (let count = 0; count < 100 && depth < limit; count++) {
    const parent = parentOf(text);
    if (parent === null || seen.has(parent)) break;
    seen.add(parent);
    const marked = jobs.hasExhaustionSplit(repository, parent);
    if (marked) {
      depth++;
      if (depth >= limit) break;
    }
    let issue;
    try {
      issue = await forge.getIssue(repository, parent);
      if (!issue) break;
      text = issue.body;
    } catch (error) {
      logger.error('could not read #' + parent + ' for split depth of #' + number + ':', (error as Error)?.message);
      break;
    }
    if (marked) continue;
    if (!identityRead) {
      identityRead = true;
      try {
        login = (await forge.agentLogin?.())?.toLowerCase() ?? null;
      } catch (error) {
        logger.error('could not read agent identity for split depth of #' + number + ':', (error as Error)?.message);
      }
    }
    if (!login) continue;
    const pages = new Set<string>();
    for (let page = 1; ; page++) {
      try {
        const comments = await forge.listComments(repository, parent, 50, 'issue', page);
        if (!comments.length) break;
        const signature = JSON.stringify(comments);
        if (pages.has(signature)) break;
        pages.add(signature);
        if (
          comments.some(
            (comment) =>
              comment.user?.login?.toLowerCase() === login && SPLIT_COMMENT.test(comment.body.split(/\r?\n/, 1)[0]),
          )
        ) {
          depth++;
          break;
        }
      } catch (error) {
        logger.error(
          'could not read comments on #' + parent + ' for split depth of #' + number + ':',
          (error as Error)?.message,
        );
        break;
      }
    }
  }
  return depth;
}
