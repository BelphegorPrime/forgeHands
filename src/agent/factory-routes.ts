import { factoryOf } from '../runtime/config/factory-profiles.ts';
import type { FactoryProfiles, ResolvedFactory } from '../types/factory.ts';
import type { Job, Route } from '../types.ts';

// How a factory profile (README, "Factory profiles") limits the routes of its repository. A repository without a factory gets its route
// back untouched, so an install without profiles behaves as before. A profile only ever narrows a route, it never picks another one.

type FactoryConfig = { factoryProfiles?: FactoryProfiles; routes: ReadonlyMap<string, Route> };

export function tierAllowed(factory: ResolvedFactory | undefined, tier: string): boolean {
  const allowed = factory?.limits.allowedTiers;
  return !allowed || allowed.includes(tier);
}

function lower(limit: number | null, other: number | null): number | null {
  if (limit === null) return other;
  return other === null ? limit : Math.min(limit, other);
}

// The targets a profile forbids are taken off the route here, so every escalation and fallback decision sees the same route and none of them
// can announce a start on a tier the run would not get.
function narrowed(factory: ResolvedFactory, route: Route, routes: ReadonlyMap<string, Route>): Route {
  const permitted = (label: string | null) => {
    const target = label === null ? undefined : routes.get(label);
    return target && !tierAllowed(factory, target.tier) ? null : label;
  };
  return {
    ...route,
    maxIterations: lower(route.maxIterations, factory.limits.maxIterations) as number,
    maxBudget: lower(route.maxBudget, factory.limits.maxBudget),
    escalateTo: permitted(route.escalateTo),
    fallbackTo: permitted(route.fallbackTo),
  };
}

/** The route as the repository may use it. Without a factory it is the configured route itself. */
export function routeWithin<R extends Route | undefined>(config: FactoryConfig, repository: string, route: R): R {
  const factory = factoryOf(config.factoryProfiles, repository);
  return factory && route ? (narrowed(factory, route, config.routes) as R) : route;
}

/** The follow-up rounds a ticket of the repository gets: the configured number, or fewer when its profile says so. */
export function roundsWithin(config: FactoryConfig, repository: string, rounds: number): number {
  return lower(rounds, factoryOf(config.factoryProfiles, repository)?.limits.maxRounds ?? null) as number;
}

/** Does the profile of the repository require an OK of the security review for every merge? */
export function requiresSecurityReview(config: FactoryConfig, repository: string): boolean {
  return factoryOf(config.factoryProfiles, repository)?.limits.securityReview === true;
}

/** What a run keeps of its factory: a later change of the config file, or a restart, does not change which settings it started with. */
export function factoryPin(factory: ResolvedFactory): NonNullable<Job['factory']> {
  return {
    profile: factory.profile,
    version: factory.profileVersion,
    revision: factory.revision,
    max_iterations: factory.limits.maxIterations,
  };
}

/** The effective settings of every factory and what they make of each configured route, for an operator to read before a start. */
export function explainFactories(profiles: FactoryProfiles | undefined, routes: ReadonlyMap<string, Route>) {
  return (profiles?.factories ?? []).map((factory) => ({
    repository: factory.repository,
    profile: factory.profile,
    profile_version: factory.profileVersion,
    revision: factory.revision,
    allowed_tiers: factory.limits.allowedTiers,
    max_concurrent: factory.limits.maxConcurrent,
    max_rounds: factory.limits.maxRounds,
    security_review: factory.limits.securityReview,
    checks: factory.checks.map(({ id, version }) => ({ id, version })),
    routes: [...routes].map(([label, route]) => {
      const own = narrowed(factory, route, routes);
      return {
        route: label,
        tier: route.tier,
        starts: tierAllowed(factory, route.tier),
        max_iterations: own.maxIterations,
        max_budget: own.maxBudget,
        escalate_to: own.escalateTo,
        fallback_to: own.fallbackTo,
      };
    }),
  }));
}
