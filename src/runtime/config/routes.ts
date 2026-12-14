import { configNumber, decodeJsonConfigObject } from '../../config-decoders.ts';
import type { Json, Route, RouteKind } from '../../types.ts';
import { positiveInt, REPO, UUID } from './primitives.ts';

// LABEL_ROUTES ("on": "pull_request" for a label on a pull request, a follow-up round): {"ai:plan": {"profile": "<agent profile uuid>", "tier": "strong", "max_iterations": 80, "max_budget": 1.5}, ...}
export function parseRoutes(text: string): Map<string, Route> {
  const decoded = decodeJsonConfigObject(text);
  if (!decoded.ok && decoded.issues[0]?.code === 'invalid_format') throw new Error('LABEL_ROUTES must be valid JSON');
  if (!decoded.ok || Object.keys(decoded.value).length === 0)
    throw new Error('LABEL_ROUTES must be a non-empty JSON object');
  const routes = new Map<string, Route>();
  for (const [label, route] of Object.entries(decoded.value as Record<string, Json>)) {
    if (!route || typeof route !== 'object' || !UUID.test(String(route.profile || ''))) {
      throw new Error('LABEL_ROUTES entry ' + label + ' needs a "profile" agent profile UUID');
    }
    const budget = route.max_budget === undefined ? null : Number(route.max_budget);
    if (budget !== null && !(budget > 0)) throw new Error('LABEL_ROUTES entry ' + label + ': max_budget must be > 0');
    routes.set(label, {
      profile: route.profile,
      tier: String(route.tier || 'default'),
      maxIterations: positiveInt(route.max_iterations, 100, 'max_iterations of ' + label, 1000) as number,
      maxBudget: budget,
      maxConcurrent:
        route.max_concurrent === undefined
          ? null
          : (positiveInt(route.max_concurrent, null, 'max_concurrent of ' + label, 100) as number),
      // "on": "pull_request" makes the route fire for a label on the pull request of an issue (branch ai/issue-<n>).
      kind: ([
        'pull_request',
        'ci_failure',
        'ci_success',
        'epic_done',
        'conflict',
        'sensitive_review',
        'main_red',
        'release',
      ].includes(route.on)
        ? route.on
        : 'issue') as RouteKind,
      // "escalate_to": "<label of another route>": the last round (see ESCALATE_FROM_ROUND) runs with the profile and tier of that route; an issue
      // route's worker that ends empty twice (no pull request, no comment) runs once more there before a human is called (see checkDelivery).
      escalateTo: route.escalate_to === undefined ? null : String(route.escalate_to),
      // "fallback_to": "<label of another route>": while the tier of this route is out of quota, jobs start with the profile and tier of that route.
      fallbackTo: route.fallback_to === undefined ? null : String(route.fallback_to),
      // "forgejo_token_secret": the reviewer's own Forgejo user (the author of a pull request cannot approve it), see loadConfig.
      forgejoTokenSecret: route.forgejo_token_secret === undefined ? null : String(route.forgejo_token_secret),
    });
  }
  for (const [label, route] of routes) {
    if (route.fallbackTo === null) continue;
    const target = routes.get(route.fallbackTo);
    if (route.fallbackTo === label || !target)
      throw new Error('LABEL_ROUTES entry ' + label + ': fallback_to must name another configured route');
    if (target.fallbackTo !== null)
      throw new Error(
        'LABEL_ROUTES entry ' + label + ': fallback_to must name a route without a fallback_to of its own',
      );
  }
  for (const [label, route] of routes) {
    if (route.escalateTo === null) continue;
    if (!['pull_request', 'ci_failure', 'conflict', 'issue'].includes(route.kind))
      throw new Error(
        'LABEL_ROUTES entry ' +
          label +
          ': escalate_to only applies to a route that is a round (on: pull_request, ci_failure or conflict) or an issue route (no on)',
      );
    if (route.escalateTo === label || !routes.has(route.escalateTo))
      throw new Error('LABEL_ROUTES entry ' + label + ': escalate_to must name another configured route');
  }
  return routes;
}

// REPO_WEIGHTS: {"owner/repo": 5, ...}. A repository without an entry has weight 1; a higher weight means a larger share of the starts.
export function parseRepoWeights(raw: string | undefined): Map<string, number> {
  const weights = new Map<string, number>();
  if (!raw || !raw.trim()) return weights;
  const decoded = decodeJsonConfigObject(raw);
  if (!decoded.ok) throw new Error('REPO_WEIGHTS must be a JSON object such as {"owner/repo": 2}');
  for (const [repo, weight] of Object.entries(decoded.value)) {
    if (!REPO.test(repo.toLowerCase())) throw new Error('Invalid REPO_WEIGHTS entry: ' + repo);
    if (typeof weight !== 'number' || !(weight > 0) || weight > 1000)
      throw new Error('REPO_WEIGHTS: the weight of ' + repo + ' must be a number above 0 and at most 1000');
    weights.set(repo.toLowerCase(), weight);
  }
  return weights;
}

export function parsePriorityLabels(raw: string | undefined): Map<string, number> {
  const result = new Map<string, number>();
  if (raw === undefined || raw === '') return result;
  const decoded = decodeJsonConfigObject(raw);
  if (!decoded.ok) throw new Error('PRIORITY_LABELS must be a JSON object such as {"prio:urgent": 100}');
  const entries = Object.entries(decoded.value);
  if (entries.length > 50) throw new Error('PRIORITY_LABELS must have at most 50 entries');
  for (const [label, value] of entries) {
    if (!label.trim() || label.length > 100)
      throw new Error('PRIORITY_LABELS labels must be non-empty and at most 100 characters');
    if (typeof value !== 'number' || !Number.isInteger(value))
      throw new Error('PRIORITY_LABELS values must be integers');
    if (value < -1000 || value > 1000) throw new Error('PRIORITY_LABELS values must be between -1000 and 1000');
    result.set(label.toLowerCase(), value);
  }
  return result;
}
export function priorityAgingHours(raw: string | undefined): number {
  if (raw === undefined) return 24;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 8760)
    throw new Error('PRIORITY_AGING_HOURS must be a number of hours above 0 and at most 8760');
  return hours;
}
export function priorityInherit(raw: string | undefined): boolean {
  if (raw === undefined || raw === '0') return false;
  if (raw === '1') return true;
  throw new Error('PRIORITY_INHERIT must be 0 or 1');
}
