import type { ForgeEvent, Logger } from '../types.ts';
import type { Comment, Forge } from '../types/forge.ts';
import { agentBranch } from './bot.ts';

// One review, inline review comment or conversation comment as the forge wrote it. The body is data: prompt.ts fences it and labels its author.
export interface DiscussionEntry {
  kind: 'review' | 'review comment' | 'comment';
  ref: string;
  author: string;
  at: string;
  body: string;
}

// The reviews and comments a worker run works on. `readFailed` means the forge could not answer, so the run starts without them.
export interface Discussion {
  readFailed: boolean;
  entries: DiscussionEntry[];
}

// The reads a discussion needs, so a test can pass a double instead of a forge.
export type DiscussionForge = Pick<Forge, 'listComments' | 'listReviews' | 'listReviewComments' | 'listPulls'>;

// ForgeHands reads the discussion itself so the worker does not need a read path for it. A reviewer, a security review and a revert
// keep their own reads, so the worker prompts are the only ones that ask for this.
export function readsDiscussion(event: ForgeEvent, isEpic: boolean): boolean {
  if (isEpic || event.type === 'epic.done' || event.type === 'ci.main_failure') return false;
  if (!event.pull_request) return true;
  return !['ci.success', 'ci.sensitive', 'pull_request.conflict'].includes(event.type);
}

// A failed read is logged and the run goes on without the discussion: the prompt then says so, instead of sending the worker to fetch it.
export async function readDiscussion(forge: DiscussionForge, event: ForgeEvent, logger: Logger): Promise<Discussion> {
  const repository = event.repository.full_name;
  try {
    const entries: DiscussionEntry[] = [];
    if (event.pull_request) {
      entries.push(...(await pullEntries(forge, repository, event.pull_request.number)));
    } else {
      const comments = await forge.listComments(repository, event.issue.number, 100, 'issue');
      entries.push(...commentEntries(comments));
      // A ticket that already has a pull request on its agent branch continues it, so that discussion is part of the prompt too.
      const pull = event.bot ? undefined : await openPullOfBranch(forge, repository, event.issue.number);
      if (pull) entries.push(...(await pullEntries(forge, repository, pull)));
    }
    return { readFailed: false, entries: entries.filter((entry) => entry.body.trim() !== '') };
  } catch (error) {
    logger.error('could not read the reviews and comments for the prompt: ' + (error as Error).message);
    return { readFailed: true, entries: [] };
  }
}

async function pullEntries(forge: DiscussionForge, repository: string, number: number): Promise<DiscussionEntry[]> {
  const entries: DiscussionEntry[] = [];
  for (const review of await forge.listReviews(repository, number)) {
    const ref = 'review ' + review.id;
    entries.push({
      kind: 'review',
      ref,
      author: review.user?.login ?? '',
      at: review.submitted_at ?? '',
      body: review.body ?? '',
    });
    for (const comment of await forge.listReviewComments(repository, number, review.id)) {
      entries.push(...commentEntries([comment], 'review comment', ref));
    }
  }
  entries.push(...commentEntries(await forge.listComments(repository, number, 100, 'pull')));
  return entries;
}

function commentEntries(
  comments: Comment[],
  kind: 'comment' | 'review comment' = 'comment',
  reviewRef?: string,
): DiscussionEntry[] {
  return comments.map((comment) => ({
    kind,
    ref: reviewRef ?? 'comment ' + (comment.id ?? 'unknown'),
    author: comment.user?.login ?? '',
    at: comment.created_at ?? '',
    body: comment.body ?? '',
  }));
}

// The open pull request whose head is the agent branch of the ticket, or undefined when the ticket has none.
async function openPullOfBranch(
  forge: DiscussionForge,
  repository: string,
  issue: number,
): Promise<number | undefined> {
  const branch = agentBranch(issue);
  const pulls = await forge.listPulls(repository, { state: 'open', limit: 100 });
  return pulls.find((pull) => pull.head.ref === branch)?.number;
}
