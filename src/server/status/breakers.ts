import { CloneBreaker } from '../../agent/clone-breaker.ts';
import { ProviderBreaker } from '../../agent/provider-breaker.ts';
import type { JobLedger, JobStore } from '../../store/jobs.ts';
import type { DirectConfig } from '../../types.ts';
import { iso } from './shared.ts';
import type { CloneBreakerStatus } from './types.ts';

// The published breaker view: normalize the durable record at `now` as the scheduler does, then keep only state and timing. Evidence,
// conversation ids and the trial's owner never leave the ledger.
function breakerStatus(snapshot: ReturnType<CloneBreaker['snapshot']>): CloneBreakerStatus {
  return {
    state: snapshot.state,
    since: iso(snapshot.since),
    retry_at: iso(snapshot.retry_at),
    trial_until: iso(snapshot.trial_until),
  };
}

// The clone breaker and the provider breaker of every route tier, read from the ledger at `now`.
export function breakersSection(config: DirectConfig, jobs: JobLedger, now: number) {
  return {
    clone_breaker: breakerStatus(new CloneBreaker(jobs, () => now).snapshot()),
    provider_breakers: Object.fromEntries(
      [...new Set([...config.routes.values()].map(({ tier }) => tier))]
        .sort()
        .map((tier) => [tier, breakerStatus(new ProviderBreaker(jobs, () => now).snapshot(tier))]),
    ),
  };
}
