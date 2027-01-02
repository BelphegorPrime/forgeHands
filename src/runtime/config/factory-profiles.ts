import { createHash } from 'node:crypto';
import type { Route } from '../../types.ts';
import { isRecord } from '../../utils/records.ts';
import type {
  FactoryLimitKey,
  FactoryLimits,
  FactoryProfile,
  FactoryProfiles,
  PinnedCheck,
  ResolvedFactory,
} from '../../types/factory.ts';
import type { CheckRegistry } from '../extensions.ts';
import { parseLogicalFactories } from './logical-factories.ts';
import { positiveInt, REPO } from './primitives.ts';

// Operator-owned factory profiles (epic #1607, #1618). They come from the trusted config file only, never from a repository, and a profile
// can be reused by several repositories. A repository may override only the limits its profile lists as overridable, and only to tighten them.

export const FACTORY_LIMIT_KEYS: readonly FactoryLimitKey[] = [
  'allowed_tiers',
  'max_iterations',
  'max_budget',
  'max_concurrent',
  'max_rounds',
  'security_review',
];

const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TIER = /^[a-z0-9_-]{1,50}$/i;
const PROFILE_KEYS = [
  'id',
  'version',
  'allowed_tiers',
  'max_iterations',
  'max_budget',
  'max_concurrent',
  'max_rounds',
  'security_review',
  'overridable',
  'checks',
];
const FACTORY_KEYS = ['repository', 'profile', 'profile_version', 'overrides'];

function limitValue(key: FactoryLimitKey, value: unknown, name: string): FactoryLimits[keyof FactoryLimits] {
  if (key === 'allowed_tiers') {
    // An empty list would hold every run of the repository, which is never what a missing tier name should do.
    if (!Array.isArray(value) || value.length === 0) throw new Error(name + ' must be a list of at least one tier');
    for (const tier of value)
      if (typeof tier !== 'string' || !TIER.test(tier))
        throw new Error(name + ' needs tiers of letters, digits, dash or underscore');
    if (new Set(value).size !== value.length) throw new Error(name + ' lists a tier twice');
    return [...(value as string[])].sort();
  }
  if (key === 'max_budget') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !(value > 0))
      throw new Error(name + ' must be a number above 0');
    return value;
  }
  if (key === 'security_review') {
    if (typeof value !== 'boolean') throw new Error(name + ' must be true or false');
    return value;
  }
  return positiveInt(value, null, name, key === 'max_iterations' ? 1000 : 100);
}

function limitsOf(entry: Record<string, unknown>, name: string): FactoryLimits {
  return {
    allowedTiers:
      entry.allowed_tiers === undefined
        ? null
        : (limitValue('allowed_tiers', entry.allowed_tiers, name + ' allowed_tiers') as string[]),
    maxIterations: limitValue('max_iterations', entry.max_iterations, name + ' max_iterations') as number | null,
    maxBudget:
      entry.max_budget === undefined
        ? null
        : (limitValue('max_budget', entry.max_budget, name + ' max_budget') as number),
    maxConcurrent: limitValue('max_concurrent', entry.max_concurrent, name + ' max_concurrent') as number | null,
    maxRounds: limitValue('max_rounds', entry.max_rounds, name + ' max_rounds') as number | null,
    securityReview:
      entry.security_review === undefined
        ? false
        : (limitValue('security_review', entry.security_review, name + ' security_review') as boolean),
  };
}

function onlyKeys(entry: Record<string, unknown>, allowed: readonly string[], name: string): void {
  for (const key of Object.keys(entry))
    if (!allowed.includes(key)) throw new Error(name + ' has an unsupported setting: ' + key);
}

function listOf(value: unknown, name: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(name + ' must be a list');
  return value;
}

// The revision covers the profile's identity, its effective limits and its pinned checks, so any change to a run's settings changes it.
function revisionOf(profile: FactoryProfile, limits: FactoryLimits, checks: readonly PinnedCheck[]): string {
  const canonical = JSON.stringify([
    profile.id,
    profile.version,
    [
      limits.allowedTiers,
      limits.maxIterations,
      limits.maxBudget,
      limits.maxConcurrent,
      limits.maxRounds,
      limits.securityReview,
    ],
    checks.map((check) => [check.id, check.version, check.revision]),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

function parseProfile(entry: unknown, checks: CheckRegistry): FactoryProfile {
  if (!isRecord(entry)) throw new Error('a factory profile must be a mapping');
  onlyKeys(entry, PROFILE_KEYS, 'a factory profile');
  if (typeof entry.id !== 'string' || !PROFILE_ID.test(entry.id))
    throw new Error('a factory profile needs an id of lowercase letters, digits and dashes');
  const id = entry.id;
  const name = 'factory profile ' + id;
  if (!Number.isSafeInteger(entry.version) || (entry.version as number) < 1)
    throw new Error(name + ' needs a version that is a whole number of at least 1');
  const overridable: FactoryLimitKey[] = [];
  for (const key of listOf(entry.overridable, name + ' overridable')) {
    if (typeof key !== 'string' || !(FACTORY_LIMIT_KEYS as readonly string[]).includes(key))
      throw new Error(name + ' lists an overridable setting that does not exist');
    if (overridable.includes(key as FactoryLimitKey)) throw new Error(name + ' lists ' + key + ' twice');
    overridable.push(key as FactoryLimitKey);
  }
  const pinned = listOf(entry.checks, name + ' checks').map((selection) => {
    if (!isRecord(selection) || typeof selection.id !== 'string' || !Number.isSafeInteger(selection.version))
      throw new Error(name + ' checks need an id and a whole-number version');
    onlyKeys(selection, ['id', 'version'], name + ' check');
    // The operator config is the only source: a check that is not registered, or at another version, stops the start.
    return checks.select({ id: selection.id, version: selection.version as number }, 'operator');
  });
  const limits = limitsOf(entry, name);
  const profile: FactoryProfile = { id, version: entry.version as number, limits, overridable, checks: pinned };
  return profile;
}

function resolveFactory(entry: unknown, profiles: ReadonlyMap<string, FactoryProfile>): ResolvedFactory {
  if (!isRecord(entry)) throw new Error('a factory must be a mapping');
  onlyKeys(entry, FACTORY_KEYS, 'a factory');
  if (typeof entry.repository !== 'string' || !REPO.test(entry.repository.toLowerCase()))
    throw new Error('a factory needs a repository of the form owner/repo');
  const repository = entry.repository.toLowerCase();
  const name = 'factory ' + repository;
  const profile = typeof entry.profile === 'string' ? profiles.get(entry.profile) : undefined;
  if (!profile) throw new Error(name + ' names a profile that is not defined');
  if (entry.profile_version !== undefined && entry.profile_version !== profile.version)
    throw new Error(
      name +
        ' pins profile ' +
        profile.id +
        ' at version ' +
        String(entry.profile_version) +
        ', but it is at ' +
        profile.version,
    );
  if (entry.overrides !== undefined && !isRecord(entry.overrides))
    throw new Error(name + ' overrides must be a mapping');
  const overrides = isRecord(entry.overrides) ? entry.overrides : {};
  const limits: FactoryLimits = { ...profile.limits };
  for (const [key, value] of Object.entries(overrides)) {
    if (
      !(FACTORY_LIMIT_KEYS as readonly string[]).includes(key) ||
      !profile.overridable.includes(key as FactoryLimitKey)
    )
      throw new Error(name + ' may not override ' + key + ' in profile ' + profile.id);
    const override = limitValue(key as FactoryLimitKey, value, name + ' ' + key);
    // A repository may only tighten a limit: a higher value than the profile's would relax it.
    if (key === 'allowed_tiers') {
      const allowed = profile.limits.allowedTiers;
      if (allowed !== null && (override as string[]).some((tier) => !allowed.includes(tier)))
        throw new Error(name + ' may not allow a tier that the profile does not allow');
      limits.allowedTiers = override as string[];
    } else if (key === 'max_budget') {
      const limit = profile.limits.maxBudget;
      if (limit !== null && (override as number) > limit)
        throw new Error(name + ' may not raise max_budget above the profile');
      limits.maxBudget = override as number;
    } else if (key === 'max_iterations') {
      const limit = profile.limits.maxIterations;
      if (limit !== null && (override as number) > limit)
        throw new Error(name + ' may not raise max_iterations above the profile');
      limits.maxIterations = override as number;
    } else if (key === 'max_rounds') {
      const limit = profile.limits.maxRounds;
      if (limit !== null && (override as number) > limit)
        throw new Error(name + ' may not raise max_rounds above the profile');
      limits.maxRounds = override as number;
    } else if (key === 'security_review') {
      if (profile.limits.securityReview && !override)
        throw new Error(name + ' may not switch off the security_review of the profile');
      limits.securityReview = override as boolean;
    } else {
      const limit = profile.limits.maxConcurrent;
      if (limit !== null && (override as number) > limit)
        throw new Error(name + ' may not raise max_concurrent above the profile');
      limits.maxConcurrent = override as number;
    }
  }
  return {
    repository,
    profile: profile.id,
    profileVersion: profile.version,
    limits,
    checks: profile.checks,
    revision: revisionOf(profile, limits, profile.checks),
  };
}

/**
 * Reads the factory_profiles section of the trusted config file. An absent section is undefined, so an existing install keeps its
 * behaviour. Every problem stops the start (or refuses a reload) and names the entry at fault, never a value.
 */
export function parseFactoryProfiles(raw: unknown, checks: CheckRegistry): FactoryProfiles | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error('factory_profiles must be a mapping with profiles and factories lists');
  onlyKeys(raw, ['profiles', 'factories', 'logical_factories'], 'factory_profiles');
  const profiles = new Map<string, FactoryProfile>();
  for (const entry of listOf(raw.profiles, 'factory_profiles.profiles')) {
    const profile = parseProfile(entry, checks);
    if (profiles.has(profile.id)) throw new Error('factory profile ' + profile.id + ' is defined twice');
    profiles.set(profile.id, profile);
  }
  const factories: ResolvedFactory[] = [];
  for (const entry of listOf(raw.factories, 'factory_profiles.factories')) {
    const factory = resolveFactory(entry, profiles);
    // One repository has one factory: two would make the limits of a run ambiguous.
    if (factories.some((other) => other.repository === factory.repository))
      throw new Error('factory ' + factory.repository + ' is assigned more than once');
    factories.push(factory);
  }
  const logicalFactories = parseLogicalFactories(raw.logical_factories);
  return { profiles: [...profiles.values()], factories, logicalFactories };
}

/** The factory of a repository, or undefined when the operator assigned it none (the legacy settings apply). */
export function factoryOf(profiles: FactoryProfiles | undefined, repository: string): ResolvedFactory | undefined {
  return profiles?.factories.find((factory) => factory.repository === repository.toLowerCase());
}

/**
 * A profile that requires the security review needs a reviewer that can give it, or every merge of its repositories would end at a human.
 * Checked at the start, like the same needs of an enforced risk policy: the worker must not be able to write the verdict.
 */
export function assertFactoryReviews(
  profiles: FactoryProfiles,
  context: { routes: ReadonlyMap<string, Route>; securityReviewers: ReadonlySet<string> | null | undefined },
): void {
  for (const { repository, limits } of profiles.factories) {
    if (!limits.securityReview) continue;
    const needs = 'factory ' + repository + ' requires a security review and needs ';
    if (!context.securityReviewers?.size) throw new Error(needs + 'SECURITY_REVIEWERS');
    const routes = [...context.routes.values()].filter((route) => route.kind === 'sensitive_review');
    if (!routes.length) throw new Error(needs + 'a sensitive_review route');
    if (routes.some((route) => !route.forgejoTokenSecret))
      throw new Error(
        needs +
          '"forgejo_token_secret" on every sensitive_review route, so that the worker cannot sign as the security reviewer',
      );
    // The first route is the one that is started (see SecurityReview.startSecurityReview).
    if (limits.allowedTiers && !limits.allowedTiers.includes(routes[0].tier))
      throw new Error(needs + 'the tier of its sensitive_review route in allowed_tiers');
  }
}
