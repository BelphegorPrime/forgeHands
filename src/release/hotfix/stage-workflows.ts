import type { Forge } from '../../types/forge.ts';

// The stage workflow the hotfix staging starts in each release repository (see stage-dispatch.ts).
export const hotfixStageWorkflow = '.forgejo/workflows/hotfix-stage-anchor.yaml';

// A repository without the stage workflow cannot be staged, so this is a configuration error: the caller refuses to start rather than
// failing at the first dispatch. Only a forge that can check for a file can say so.
export async function requireHotfixStageWorkflows(
  repositories: Iterable<string>,
  forge: Pick<Forge, 'fileExists'>,
): Promise<void> {
  for (const repository of repositories) {
    if (!forge.fileExists) throw new Error('hotfix staging needs a forge that can check for ' + hotfixStageWorkflow);
    if (!(await forge.fileExists(repository, hotfixStageWorkflow)))
      throw new Error('hotfix staging needs ' + hotfixStageWorkflow + ' in ' + repository + ' (RELEASE_REPOS)');
  }
}
