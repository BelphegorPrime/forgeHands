// The declarative format of an end-to-end scenario. A scenario is data: a list of steps that the runner (runner.ts) carries out against a
// test repository through the forge client, and that predicates (predicates.ts) check. A new bug becomes a new scenario, not new code.
//
// References: a step that creates a ticket names it (`as`), and a later step can use `$name` in a number or a text. `$ticket` is the
// number of that ticket. A wait with `as` captures the number of the pull request it found.

import { type Decoder, decodeIssue, decodeRecord } from '../utils/decoder.ts';

export interface CommentMatch {
  /** The text a comment must contain (`$name` references are expanded). */
  contains: string;
  /** At least this many comments contain it (default 1). */
  min?: number;
  /** At most this many (default: any number). */
  max?: number;
}

/** What a step checks on the forge (or, for runs, in the ledger of ForgeHands). Exactly one kind per predicate. */
export type Predicate =
  /** An issue: its state, a label on it, a comment on it. */
  | { issue: string; state?: 'open' | 'closed'; hasLabel?: string; comment?: CommentMatch }
  /** A pull request: its state (`merged` is a merged one), a label on it, a comment on it. */
  | { pull: string; state?: 'open' | 'closed' | 'merged'; hasLabel?: string; comment?: CommentMatch }
  /** A pull request whose head branch is this name (`$name` expanded), in the given state; the step's `as` captures its number. */
  | { findPull: string; state?: 'open' | 'closed' | 'merged' }
  /** The combined commit status of the commit a pull request merged into the default branch. */
  | { mergeCommit: string; status: string }
  /** The combined commit status of the tip of a branch; `default` is the default branch of the repository. */
  | { branch: string; status: string }
  /**
   * How many runs ForgeHands started for this issue (the ledger, not the forge): under every issue route, or only under `label` when it is
   * given. A ticket that is escalated or sent to a fallback route keeps counting, so leave `label` out unless the route is the point.
   */
  | { runs: string; label?: string; atLeast?: number; exactly?: number }
  /**
   * How many of the runs ForgeHands started for this issue were restarts caused by a revert of its change (the run's event carries the
   * `revert_retry` marker, set by Dispatcher.revertMerged). Under every issue route, as `runs` is; a hand-back escalation is not one of them.
   */
  | { revertRestarts: string; atLeast?: number; exactly?: number };

export type Step =
  /** Creates an issue with a body, puts the label on it (a route of LABEL_ROUTES starts a run) and remembers its number as `as`. */
  | { do: 'ticket'; as: string; title: string; body: string; label: string }
  /** Polls until the predicate holds. `timeoutMinutes` (default: the rest of the scenario's time) bounds the wait; `as` captures a number. */
  | { do: 'wait'; for: Predicate; as?: string; timeoutMinutes?: number }
  /** Checks the predicate once, now. */
  | { do: 'assert'; that: Predicate; message?: string }
  /** Waits without asking anything, so that a late restart or merge would show. */
  | { do: 'settle'; seconds: number };

export interface Scenario {
  /** The name used by E2E_SCENARIOS and as the `scenario` label of the gauge. Lower case, digits and dashes. */
  name: string;
  title: string;
  description: string;
  /** An experimental scenario is not run unless it is named in E2E_SCENARIOS: its outcome depends on the agents' behaviour. */
  experimental: boolean;
  /** What the test repository and the ForgeHands instance must have for the scenario to be deterministic (experimental ones). */
  precondition: string | null;
  steps: Step[];
}

/** The default timeout of a wait for a pull request (findPull), when the step names none. It counts from the start of the run (see runner.ts). */
export const DEFAULT_FIND_PULL_MINUTES = 20;
const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const VARIABLE = /^[a-z][a-zA-Z0-9]{0,40}$/;
const REFERENCE = /\$([a-z][a-zA-Z0-9]{0,40})/g;
const STATES = ['open', 'closed', 'merged'];

const fail = (where: string, message: string): never => {
  throw new Error('scenario ' + where + ': ' + message);
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// The variables a text refers to, so that a step using an unknown one fails at load time, not in the middle of a run.
function references(text: string): string[] {
  return [...text.matchAll(REFERENCE)].map((match) => match[1]);
}

function checkText(where: string, value: unknown, known: Set<string>, field: string): string {
  const decoded = decodeScenarioText(value);
  if (!decoded.ok) return fail(where, field + ' must be a non-empty text');
  for (const name of references(decoded.value))
    if (!known.has(name)) fail(where, field + ' refers to $' + name + ', which no earlier step sets');
  return decoded.value;
}

function checkPredicate(where: string, value: unknown, known: Set<string>): Predicate {
  const decoded = decodePredicateInput(value);
  if (!decoded.ok) {
    if (decoded.issues[0]?.code === 'invalid_type') return fail(where, 'a predicate must be an object');
    return fail(
      where,
      'a predicate needs exactly one of issue, pull, findPull, mergeCommit, branch, runs or revertRestarts',
    );
  }
  const { kind, fields: p } = decoded.value;
  const state = (allowed: string[]) => {
    if (p.state === undefined) return undefined;
    if (!allowed.includes(String(p.state))) fail(where, 'state must be one of ' + allowed.join(', '));
    return p.state;
  };
  const comment = (): CommentMatch | undefined => {
    if (p.comment === undefined) return undefined;
    const decoded = decodeCommentInput(p.comment);
    if (!decoded.ok) {
      const field = decoded.issues[0]?.path[0];
      if (field === 'min' || field === 'max') return fail(where, 'comment.' + field + ' must be a whole number');
      return fail(where, 'comment must be an object with contains, min and max');
    }
    const { contains, ...bounds } = decoded.value;
    return { contains: checkText(where, contains, known, 'comment.contains'), ...bounds };
  };
  const label = (name: unknown) => {
    const decoded = decodeScenarioText(name);
    if (!decoded.ok) return fail(where, 'hasLabel must be a label name');
    return decoded.value;
  };
  const counts = (kind: string): { atLeast?: number; exactly?: number } => {
    const atLeast = p.atLeast === undefined ? undefined : Number(p.atLeast);
    const exactly = p.exactly === undefined ? undefined : Number(p.exactly);
    if (atLeast === undefined && exactly === undefined) fail(where, kind + ' needs atLeast or exactly');
    return { atLeast, exactly };
  };
  switch (kind) {
    case 'issue':
      return {
        issue: checkText(where, p.issue, known, 'issue'),
        ...(state(['open', 'closed']) ? { state: p.state as 'open' | 'closed' } : {}),
        ...(p.hasLabel === undefined ? {} : { hasLabel: label(p.hasLabel) }),
        ...(comment() ? { comment: comment() } : {}),
      };
    case 'pull':
      return {
        pull: checkText(where, p.pull, known, 'pull'),
        ...(state(STATES) ? { state: p.state as 'open' | 'closed' | 'merged' } : {}),
        ...(p.hasLabel === undefined ? {} : { hasLabel: label(p.hasLabel) }),
        ...(comment() ? { comment: comment() } : {}),
      };
    case 'findPull':
      return {
        findPull: checkText(where, p.findPull, known, 'findPull'),
        ...(state(STATES) ? { state: p.state as 'open' | 'closed' | 'merged' } : {}),
      };
    case 'mergeCommit':
      return {
        mergeCommit: checkText(where, p.mergeCommit, known, 'mergeCommit'),
        status: checkText(where, p.status, known, 'status'),
      };
    case 'branch':
      return {
        branch: checkText(where, p.branch, known, 'branch'),
        status: checkText(where, p.status, known, 'status'),
      };
    case 'revertRestarts': {
      const { atLeast, exactly } = counts(kind);
      return {
        revertRestarts: checkText(where, p.revertRestarts, known, 'revertRestarts'),
        ...(atLeast === undefined ? {} : { atLeast }),
        ...(exactly === undefined ? {} : { exactly }),
      };
    }
    default: {
      const { atLeast, exactly } = counts(kind);
      return {
        runs: checkText(where, p.runs, known, 'runs'),
        ...(p.label === undefined ? {} : { label: label(p.label) }),
        ...(atLeast === undefined ? {} : { atLeast }),
        ...(exactly === undefined ? {} : { exactly }),
      };
    }
  }
}

type ScenarioHeader = Omit<Scenario, 'steps'> & { steps: unknown[] };

// Tolerant coercions are part of the scenario format; step references and predicate semantics stay in the parser.
export const decodeScenarioHeader: Decoder<ScenarioHeader> = (value) => {
  if (!isRecord(value)) return decodeIssue('invalid_type');
  const name = String(value.name ?? '');
  if (!NAME.test(name)) return decodeIssue('invalid_format', ['name']);
  if (typeof value.title !== 'string' || !value.title.trim()) return decodeIssue('invalid_format', ['title']);
  if (typeof value.description !== 'string') return decodeIssue('invalid_type', ['description']);
  const experimental = value.experimental === true;
  if (value.experimental !== undefined && typeof value.experimental !== 'boolean')
    return decodeIssue('invalid_type', ['experimental']);
  if (experimental && (typeof value.precondition !== 'string' || !value.precondition.trim()))
    return decodeIssue('invalid_format', ['precondition']);
  if (!Array.isArray(value.steps) || value.steps.length === 0) return decodeIssue('invalid_format', ['steps']);
  return {
    ok: true,
    value: {
      name,
      title: value.title,
      description: value.description,
      experimental,
      precondition: typeof value.precondition === 'string' ? value.precondition : null,
      steps: value.steps,
    },
  };
};

const HEADER_ERRORS: Readonly<Record<string, string>> = {
  title: 'title is missing',
  description: 'description is missing',
  experimental: 'experimental must be true or false',
  precondition: 'an experimental scenario needs a precondition',
  steps: 'steps must be a non-empty list',
};

const decodeScenarioText: Decoder<string> = (value) =>
  typeof value === 'string' && value.trim()
    ? { ok: true, value }
    : decodeIssue(typeof value === 'string' ? 'invalid_format' : 'invalid_type');

const decodeCommentInput: Decoder<{ contains: unknown; min?: number; max?: number }> = (value) => {
  const decoded = decodeRecord(value);
  if (!decoded.ok) return decoded;
  const c = decoded.value;
  const min = c.min === undefined ? undefined : Number(c.min);
  const max = c.max === undefined ? undefined : Number(c.max);
  if (min !== undefined && (!Number.isInteger(min) || min < 0)) return decodeIssue('invalid_format', ['min']);
  if (max !== undefined && (!Number.isInteger(max) || max < 0)) return decodeIssue('invalid_format', ['max']);
  return {
    ok: true,
    value: { contains: c.contains, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) },
  };
};

const decodeCapture: Decoder<string> = (value) =>
  typeof value === 'string' && VARIABLE.test(value) ? { ok: true, value } : decodeIssue('invalid_format');

function scenarioNumber(valid: (value: number) => boolean): Decoder<number> {
  return (value) => {
    const number = Number(value);
    return valid(number) ? { ok: true, value: number } : decodeIssue('invalid_format');
  };
}

const decodeTimeout = scenarioNumber((minutes) => minutes > 0 && minutes <= 1440);
const decodeSettle = scenarioNumber((seconds) => Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600);

const PREDICATE_KINDS = ['issue', 'pull', 'findPull', 'mergeCommit', 'branch', 'runs', 'revertRestarts'] as const;
type PredicateInput = { kind: (typeof PREDICATE_KINDS)[number]; fields: Record<string, unknown> };

const decodePredicateInput: Decoder<PredicateInput> = (value) => {
  if (!isRecord(value)) return decodeIssue('invalid_type');
  const kinds = PREDICATE_KINDS.filter((key) => key in value);
  if (kinds.length !== 1) return decodeIssue('invalid_format');
  return { ok: true, value: { kind: kinds[0], fields: value } };
};

/** Checks a scenario definition (for example one read from JSON) and returns it typed. Throws with the scenario and step it is wrong in. */
export function parseScenario(value: unknown): Scenario {
  const decoded = decodeScenarioHeader(value);
  if (!decoded.ok) {
    const field = decoded.issues[0]?.path[0];
    if (typeof field !== 'string' || !isRecord(value)) throw new Error('a scenario must be an object');
    const name = String(value.name ?? '');
    if (field === 'name')
      throw new Error('scenario name must be lower case letters, digits and dashes, got ' + JSON.stringify(name));
    return fail(name, HEADER_ERRORS[field]);
  }
  const { steps: rawSteps, ...header } = decoded.value;
  const where = header.name;
  const known = new Set<string>();
  const steps: Step[] = rawSteps.map((raw, index) => {
    const at = where + ', step ' + (index + 1);
    const decoded = decodeRecord(raw);
    if (!decoded.ok) return fail(at, 'a step must be an object');
    const step = decoded.value;
    const capture = (): string | undefined => {
      if (step.as === undefined) return undefined;
      const decoded = decodeCapture(step.as);
      if (!decoded.ok) return fail(at, 'as must be a name of letters and digits starting with a letter');
      return decoded.value;
    };
    const timeout = (): number | undefined => {
      if (step.timeoutMinutes === undefined) return undefined;
      const decoded = decodeTimeout(step.timeoutMinutes);
      if (!decoded.ok) return fail(at, 'timeoutMinutes must be above 0 and at most 1440');
      return decoded.value;
    };
    switch (step.do) {
      case 'ticket': {
        const as = capture();
        if (!as) fail(at, 'a ticket step needs as');
        const parsed: Step = {
          do: 'ticket',
          as: as as string,
          title: checkText(at, step.title, known, 'title'),
          body: checkText(at, step.body, known, 'body'),
          label: checkText(at, step.label, known, 'label'),
        };
        known.add(as as string);
        return parsed;
      }
      case 'wait': {
        const for_ = checkPredicate(at, step.for, known);
        const as = capture();
        if (as && !('findPull' in for_)) fail(at, 'only a findPull wait captures a number (as)');
        if (as) known.add(as);
        // A pull request that does not appear within 20 minutes of the start of its run is a failed run, not a reason to wait for the rest of the
        // scenario's time.
        const minutes = timeout() ?? ('findPull' in for_ ? DEFAULT_FIND_PULL_MINUTES : undefined);
        return {
          do: 'wait',
          for: for_,
          ...(as ? { as } : {}),
          ...(minutes === undefined ? {} : { timeoutMinutes: minutes }),
        };
      }
      case 'assert': {
        const that = checkPredicate(at, step.that, known);
        return { do: 'assert', that, ...(step.message === undefined ? {} : { message: String(step.message) }) };
      }
      case 'settle': {
        const decoded = decodeSettle(step.seconds);
        if (!decoded.ok) return fail(at, 'settle seconds must be a whole number from 1 to 3600');
        return { do: 'settle', seconds: decoded.value };
      }
      default:
        return fail(at, 'do must be ticket, wait, assert or settle, got ' + JSON.stringify(step.do));
    }
  });
  return { ...header, steps };
}
