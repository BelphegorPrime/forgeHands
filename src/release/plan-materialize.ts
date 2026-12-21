import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Forge } from '../types/forge.ts';
import { selectReleasePlanFeatures } from './plan-selection.ts';
import { readSlot, reservePlanSlot } from './plan-slot.ts';

type Proposal = Parameters<typeof selectReleasePlanFeatures>[0];
type Selection = Parameters<typeof selectReleasePlanFeatures>[1];
// The forge calls the plan makes; `readParent` is the caller's own check of the request (see app.ts), not a forge read.
type PlanForge = Required<Pick<Forge, 'ensureMilestone' | 'createMilestonedIssue'>> & {
  dependencies(repository: string, issue: number): Promise<number[]>;
  addDependency(repository: string, issue: number, dependency: number): Promise<void>;
  readParent(
    repository: string,
    issue: number,
  ): Promise<{ number: number; state: 'open' | 'closed'; pull_request?: unknown }>;
};
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
/** Only a verified author/receipt handler may call this, with the original immutable proposal.
 * It does not label tickets for execution, enqueue anything, or create a release. */
export async function materializeReleasePlan(input: {
  enabled: boolean;
  dryRun: boolean;
  directory: string;
  bound: Proposal;
  signedSelection: Selection;
  forge: PlanForge;
  proposeNextMajor: boolean;
}) {
  if (input.enabled !== true || input.dryRun !== false || !isAbsolute(input.directory))
    return blocked('release_plan_materialize_disabled');
  const decision = selectReleasePlanFeatures(input.bound, input.signedSelection, input.proposeNextMajor);
  if (decision.status !== 'selected') return decision;
  const { directory, bound, forge } = input;
  const { repository, issue } = bound.proposal;
  const key = createHash('sha256')
    .update(JSON.stringify([repository, issue]))
    .digest('hex');
  try {
    const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if ((await dir.stat()).mode & 0o077) return blocked('release_plan_materialize_directory_untrusted');
    } finally {
      await dir.close();
    }
    const parent = await forge.readParent(repository, issue);
    if (parent?.number !== issue || parent.state !== 'open' || parent.pull_request != null)
      return blocked('release_plan_parent_unverified');
    const selected = JSON.stringify([1, bound.digest, decision.selected.map(({ id }) => id)]);
    if ((await reservePlanSlot(directory, key, selected)) === 'different')
      return blocked('release_plan_selection_already_bound');
    const milestone = await forge.ensureMilestone(repository, decision.version);
    if (!positive(milestone)) return blocked('release_plan_milestone_unverified');
    const tickets: number[] = [];
    for (const feature of decision.selected) {
      const prefix = key + '.' + feature.id;
      const slot = prefix + '.attempt';
      const done = prefix + '.issue';
      const attempted = await reservePlanSlot(
        directory,
        slot,
        JSON.stringify([1, bound.digest, feature.id, milestone]),
      );
      if (attempted === 'different') return blocked('release_plan_milestone_changed');
      let number: number;
      if (attempted === 'won') {
        // Put planner output in a fenced quote, rather than turning it into GitHub links, mentions or commands.
        const safe = (text: string) => text.replace(/[`@]/g, ' ');
        number = await forge.createMilestonedIssue(
          repository,
          feature.title,
          'Part of #' +
            issue +
            '\n\nRelease target: ' +
            decision.version +
            (decision.majorProposed ? ' (major proposed: a selected feature is breaking)' : '') +
            '\n\n~~~text\n' +
            safe(feature.reason) +
            '\nSize: ' +
            feature.size +
            '\n~~~\n',
          milestone,
        );
        if (
          !positive(number) ||
          number === issue ||
          (await reservePlanSlot(directory, done, JSON.stringify(number))) === 'different'
        )
          return blocked('release_plan_feature_unconfirmed');
      } else {
        const saved = await readSlot(join(directory, done));
        number = saved === null ? 0 : JSON.parse(saved);
        if (!positive(number) || number === issue) return blocked('release_plan_feature_unconfirmed');
      }
      if (!(await forge.dependencies(repository, issue)).includes(number)) {
        try {
          await forge.addDependency(repository, issue, number);
        } catch {
          // A lost response might have created the dependency. Read back before returning success.
        }
        if (!(await forge.dependencies(repository, issue)).includes(number))
          return blocked('release_plan_dependency_unconfirmed');
      }
      tickets.push(number);
    }
    return { status: 'materialized', milestone, tickets } as const;
  } catch {
    return blocked('release_plan_materialization_unconfirmed');
  }
}
