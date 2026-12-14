import type { Forge } from '../../types/forge.ts';

export type HotfixReads = Required<Pick<Forge, 'releaseByTag' | 'actionRun' | 'actionRunJobs' | 'getPull'>>;

/** The forge calls the hotfix flow makes, bound to the forge. A forge without them cannot run a hotfix, so it is refused here, before any read. */
export function hotfixReads(forge: Forge): HotfixReads {
  if (!forge.releaseByTag || !forge.actionRun || !forge.actionRunJobs) throw new Error('hotfix_forge_unsupported');
  return {
    releaseByTag: forge.releaseByTag.bind(forge),
    actionRun: forge.actionRun.bind(forge),
    actionRunJobs: forge.actionRunJobs.bind(forge),
    getPull: forge.getPull.bind(forge),
  };
}
