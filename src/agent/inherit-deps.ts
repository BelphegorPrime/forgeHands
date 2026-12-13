// A planner sub-issue must wait for what the planned ticket waited for. When a planner
// run ends, copy the open dependencies it had at start onto its open sub-issues, so a
// block that stopped the epic does not silently stop stopping the work it created.
// Best effort throughout (AGENTS.md): failed reads and writes are logged, never thrown.
import { isDry } from '../dry.ts';
import { metrics } from '../metrics.ts';
import type { Forge, Issue } from '../types/forge.ts';
import type { DirectConfig, Job, Json, Logger } from '../types.ts';

export interface InheritDepsHooks {
  created: (job: Job, dependencies: Json[]) => Json[];
  isPlanner: (label: string) => boolean;
}

export class InheritDeps {
  config: DirectConfig;
  forge: Forge;
  logger: Logger;
  hooks: InheritDepsHooks;

  constructor(config: DirectConfig, forge: Forge, logger: Logger, hooks: InheritDepsHooks) {
    this.config = config;
    this.forge = forge;
    this.logger = logger;
    this.hooks = hooks;
  }

  // Called after a planner run of `job` finished. Returns how many dependency links it added.
  async afterPlanner(job: Job): Promise<number> {
    const repository = job.event.repository.full_name;
    if (
      job.status !== 'done' ||
      !this.hooks.isPlanner(job.label) ||
      job.event.pull_request ||
      !this.config.forgeAccess ||
      !Array.isArray(job.local_parent_deps) ||
      !job.local_parent_deps.length ||
      isDry(this.config, repository)
    ) {
      return 0;
    }

    let dependencies: Issue[];
    try {
      dependencies = await this.forge.dependencies(repository, job.event.issue.number);
    } catch (error) {
      this.logger.error(
        'could not read the dependencies of #' + job.event.issue.number + ' to inherit them:',
        (error as Error).message,
      );
      return 0;
    }

    // The Forge write only supports local links. Old number-only snapshots are not evidence of local provenance.
    const own = repository.toLowerCase();
    const stillOpen = new Set(
      dependencies
        .filter((issue) => issue.dependencyRepository === own && issue.state === 'open')
        .map((issue) => issue.number),
    );
    const parentDeps = job.local_parent_deps.filter(
      (number) => Number.isSafeInteger(number) && number > 0 && stillOpen.has(number),
    );
    if (!parentDeps.length) return 0;

    let added = 0;
    for (const sub of this.hooks.created(job, dependencies)) {
      if (sub.dependencyRepository !== own || !Number.isSafeInteger(sub.number) || sub.number <= 0) continue;
      added += await this.inheritForSubIssue(repository, sub, parentDeps);
    }
    return added;
  }

  private async inheritForSubIssue(repository: string, sub: Issue, parentDeps: number[]): Promise<number> {
    if (sub.state !== 'open') return 0;
    if ((sub.labels ?? []).some((label) => label.name === this.config.operatorLabel)) return 0;
    if (parentDeps.includes(sub.number)) return 0;

    let existing: Set<number>;
    try {
      existing = new Set((await this.forge.dependencies(repository, sub.number)).map((issue) => issue.number));
    } catch (error) {
      this.logger.error('could not read the dependencies of #' + sub.number + ':', (error as Error).message);
      return 0;
    }

    let added = 0;
    for (const dep of parentDeps) {
      if (dep === sub.number || existing.has(dep)) continue;
      let depDependencies: Issue[];
      try {
        depDependencies = await this.forge.dependencies(repository, dep);
      } catch (error) {
        this.logger.error('could not read the dependencies of #' + dep + ':', (error as Error).message);
        continue;
      }
      // A cycle: dep already waits for this sub-issue, so the reverse link must not be added.
      if (depDependencies.some((issue) => issue.number === sub.number)) continue;
      try {
        await this.forge.addDependency(repository, sub.number, dep);
      } catch (error) {
        this.logger.error(
          'could not add the dependency #' + dep + ' to #' + sub.number + ':',
          (error as Error).message,
        );
        continue;
      }
      metrics.inc('forgehands_inherited_dependencies_total');
      added++;
    }
    return added;
  }
}
