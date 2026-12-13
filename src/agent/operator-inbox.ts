import type { Comment } from '../types/forge.ts';
import { OPERATOR_QUESTION_MARKER } from './prompt.ts';

function hasQuestionMarker(body: string): boolean {
  let fence: { char: string; width: number } | undefined;
  for (const raw of body.split(/\r?\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.char && delimiter[1].length >= fence.width && !delimiter[2].trim()) {
        fence = undefined;
      }
    } else if (delimiter && (delimiter[1][0] !== '`' || !delimiter[2].includes('`'))) {
      fence = { char: delimiter[1][0], width: delimiter[1].length };
    } else if (raw === OPERATOR_QUESTION_MARKER) {
      return true;
    }
  }
  return false;
}

type Point = { at: number; id?: number };

function strictlyAfter(a: Point, b: Point): boolean {
  return a.at > b.at || (a.at === b.at && a.id !== undefined && b.id !== undefined && a.id > b.id);
}

const normalizeLogin = (value: string | undefined) => value?.trim().toLowerCase() || undefined;

// A reply only clears a question when the authenticated identities and comment ordering prove it came later.
export function oldestUnansweredOperatorQuestion(
  comments: readonly Comment[],
  humanLogin: string | undefined,
  verifiedAgentLogins: Iterable<string>,
): number | undefined {
  const human = normalizeLogin(humanLogin);
  if (!human) return undefined;
  const agents = new Set([...verifiedAgentLogins].map(normalizeLogin).filter((login) => login && login !== human));
  if (!agents.size) return undefined;
  let latestReply: Point | undefined;
  const questions: Point[] = [];
  for (const comment of comments) {
    const login = normalizeLogin(comment.user?.login);
    if (!login || (login !== human && !agents.has(login))) continue;
    const at = Date.parse(comment.created_at);
    if (!Number.isFinite(at)) continue;
    const id = Number.isSafeInteger(comment.id) && comment.id! > 0 ? comment.id : undefined;
    const point = { at, id };
    if (login === human) {
      // At equal timestamps retain the greatest usable ID without pretending that an unknown one is ordered.
      if (
        !latestReply ||
        strictlyAfter(point, latestReply) ||
        (point.at === latestReply.at && latestReply.id === undefined && point.id !== undefined)
      ) {
        latestReply = point;
      }
    } else if (hasQuestionMarker(comment.body)) {
      questions.push(point);
    }
  }
  let since: number | undefined;
  for (const question of questions) {
    if (latestReply && strictlyAfter(latestReply, question)) continue;
    if (since === undefined || question.at < since) since = question.at;
  }
  return since;
}
