/** A workflow check as a configuration names it. */
export type CheckSelection = { id: string; version: number };
/** A selection fixed to the revision of the check it named, so a run keeps the behaviour it was started with. */
export type PinnedCheck = CheckSelection & { revision: string };

export type FactoryLimitKey =
  'allowed_tiers' | 'max_iterations' | 'max_budget' | 'max_concurrent' | 'max_rounds' | 'security_review';

/** The limits of a profile. Null means the profile sets none, so the limit of the route applies alone. */
export type FactoryLimits = {
  /** The tiers a run of the repository may use, sorted; a route of any other tier does not start. */
  allowedTiers: string[] | null;
  maxIterations: number | null;
  maxBudget: number | null;
  maxConcurrent: number | null;
  /** Follow-up rounds per ticket or dependency update. */
  maxRounds: number | null;
  /** Every merge needs an OK of the security review, whatever paths it touches. */
  securityReview: boolean;
};

export type FactoryProfile = {
  id: string;
  version: number;
  limits: FactoryLimits;
  overridable: FactoryLimitKey[];
  checks: PinnedCheck[];
};

/** The effective settings of one repository: its profile with its authorized overrides applied, and a revision that changes with any of it. */
export type ResolvedFactory = {
  repository: string;
  profile: string;
  profileVersion: number;
  limits: FactoryLimits;
  checks: PinnedCheck[];
  revision: string;
};

/** An operator-owned group of repositories with a start budget of its own (runtime/config/logical-factories.ts). */
export type LogicalFactory = {
  id: string;
  /** Lowercase owner/repo names; each repository is in at most one logical factory. */
  repositories: string[];
  /** Runs of the factory at once; null means only the global limit applies. */
  maxConcurrent: number | null;
  /** Starts of the factory in the last hour; null means only the global limit applies. */
  maxStartsPerHour: number | null;
};

export type FactoryProfiles = {
  profiles: FactoryProfile[];
  factories: ResolvedFactory[];
  logicalFactories: LogicalFactory[];
};
