import type { E2eController, E2eState } from '../../e2e/controller.ts';

// The end-to-end run state of the dashboard; null when no controller is configured. Kept out of buildStatus because the controller lives
// beside the dispatcher, not in it.
export function e2eSection(controller: Pick<E2eController, 'state'> | null): E2eState | null {
  return controller?.state() ?? null;
}
