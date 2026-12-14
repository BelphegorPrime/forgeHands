import type { Forge } from '../../types/forge.ts';
import { hotfixStageWorkflow } from '../hotfix/stage-workflows.ts';

// A file a release repository must carry, and the template ForgeHands ships for it. The stage workflow comes first: a repository
// without it cannot be staged.
export interface InitRequirement {
  path: string;
  template: string;
}

export const initRequirements: readonly InitRequirement[] = [
  { path: hotfixStageWorkflow, template: 'hotfix-stage-anchor.yaml' },
];

export interface MissingRequirements {
  repository: string;
  missing: string[];
}

// Reads the forge only; it opens nothing. A repository that already has an init ticket is skipped, so a second check does not
// ask for a second one. A forge that cannot check for files is refused, as in the start-up check, rather than reported as complete.
export async function findMissingRequirements(
  repositories: Iterable<string>,
  forge: Pick<Forge, 'fileExists'>,
  options: { requirements?: readonly InitRequirement[]; alreadyTicketed?: ReadonlySet<string> } = {},
): Promise<MissingRequirements[]> {
  const requirements = options.requirements ?? initRequirements;
  const alreadyTicketed = options.alreadyTicketed ?? new Set<string>();
  const seen = new Set<string>();
  const result: MissingRequirements[] = [];
  for (const repository of repositories) {
    if (seen.has(repository) || alreadyTicketed.has(repository)) continue;
    seen.add(repository);
    if (!forge.fileExists) throw new Error('repository init needs a forge that can check for files');
    const missing: string[] = [];
    for (const requirement of requirements) {
      if (!(await forge.fileExists(repository, requirement.path))) missing.push(requirement.path);
    }
    if (missing.length > 0) result.push({ repository, missing });
  }
  return result;
}
