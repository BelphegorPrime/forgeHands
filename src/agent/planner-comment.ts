import type { Comment } from '../types/forge.ts';
import { type Decoder, decodeIssue } from '../utils/decoder.ts';
import { isOperatorQuestionLine } from '../utils/markers.ts';

const decodePlannerCommentBody: Decoder<string[]> = (input) => {
  if (typeof input !== 'string') return decodeIssue('invalid_type');
  if (input.length > 10_000) return decodeIssue('invalid_format');
  const lines = input.split(/\r?\n/);
  while (lines.length && !lines[0].trim()) lines.shift();
  if (!lines.length) return decodeIssue('invalid_format');
  const attribution = lines[0].trim().replace(/^[*_]+|[*_]+$/g, '');
  if (/^This comment was created by an AI agent \(OpenHands\) on behalf of [^\r\n]+\.$/.test(attribution))
    lines.shift();
  while (lines.length && !lines[0].trim()) lines.shift();
  return lines.length ? { ok: true, value: lines } : decodeIssue('invalid_format');
};

// Only the last unambiguous in-run comment by the forge agent can report an outcome.
export function finalPlannerComment(
  comments: Comment[],
  agentLogin: string | null | undefined,
  started: number,
  now: number,
): string[] | null {
  const agent = agentLogin?.trim().toLowerCase();
  if (!agent) return null;
  let latest: Comment | undefined;
  let latestAt = -Infinity;
  let tied = false;
  for (const comment of comments) {
    if (comment.user?.login?.trim().toLowerCase() !== agent) continue;
    const at = Date.parse(comment.created_at);
    if (!Number.isFinite(at)) return null;
    if (at < started || at > now) continue;
    if (at > latestAt) {
      latest = comment;
      latestAt = at;
      tied = false;
    } else if (at === latestAt) {
      // Forge timestamps can have one-second resolution: an unorderable pair cannot tell us the final outcome.
      if (typeof comment.id !== 'number' || typeof latest?.id !== 'number' || comment.id === latest.id) tied = true;
      else if (comment.id > latest.id) latest = comment;
    }
  }
  if (tied || !latest) return null;
  const decoded = decodePlannerCommentBody(latest.body);
  return decoded.ok ? decoded.value : null;
}

export function isPlannerQuestion(lines: string[]): boolean {
  // The prompt defines a standalone marker, followed by the actual question. Do not match examples,
  // quotes or indented code blocks, or allow an empty marker to move a job to the human queue.
  if (!isOperatorQuestionLine(lines[0].trimEnd())) return false;
  const question = lines.slice(1).find((line) => line.trim());
  return Boolean(question && !/^(?: {4}|\t|\s*(?:>|`{3}|~{3}))/.test(question));
}
