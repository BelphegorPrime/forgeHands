// Markers ForgeHands writes into forge comments, tickets and plans and reads back later. Their wire format is stored on the forge and must
// never change: a comment written by an older version has to keep parsing.

export type CommentMarker = {
  format: (...fields: string[]) => string;
  // The fields of a line that is exactly this marker, or null for any other line.
  read: (line: string) => string[] | null;
};

// An HTML comment on a line of its own: `<!-- prefix:field:field -->`. The last field may itself hold colons.
function commentMarker(prefix: string, arity: number): CommentMarker {
  const head = '<!-- ' + prefix + ':';
  const tail = ' -->';
  return {
    format: (...fields) => {
      if (fields.length !== arity) throw new Error(prefix + ' marker needs ' + arity + ' field(s)');
      return head + fields.join(':') + tail;
    },
    read: (line) => {
      if (!line.startsWith(head) || !line.endsWith(tail) || line.length < head.length + tail.length) return null;
      const parts = line.slice(head.length, line.length - tail.length).split(':');
      if (parts.length < arity) return null;
      const fields = [...parts.slice(0, arity - 1), parts.slice(arity - 1).join(':')];
      return fields.every((field) => field && field === field.trim()) ? fields : null;
    },
  };
}

// Fields: the escalation id.
export const reviewEscalationMarker = commentMarker('forgehands:review-escalation', 1);
// Fields: the proposal digest.
export const releasePlanMarker = commentMarker('forgehands-release-plan:v1', 1);
// Fields: the plan digest, the reviewed head sha and the review nonce.
export const planReviewMarker = commentMarker('forgehands-release-plan-review:v1', 3);
// Fields: the plan digest.
export const plannedReleaseMarker = commentMarker('forgehands-planned-release:v1', 1);
// Fields: the suite run id.
export const e2eSuiteMarker = commentMarker('forgehands-e2e', 1);

// The one line a planner or worker puts above a genuine question for the operator; it is a plain line, not an HTML comment.
export const OPERATOR_QUESTION_MARKER = 'Operator question:';
export const isOperatorQuestionLine = (line: string): boolean => line === OPERATOR_QUESTION_MARKER;

// Tracks whether a line sits inside an HTML comment so that commented-out text is never read as data. Returns null for a line outside any
// comment, else whether a comment is still open after it.
export function htmlCommentCarry(line: string, open: boolean): boolean | null {
  if (!open && !line.includes('<!--')) return null;
  const lastOpen = line.lastIndexOf('<!--');
  const lastClose = line.lastIndexOf('-->');
  return lastOpen >= 0 || lastClose >= 0 ? lastOpen > lastClose : open;
}
