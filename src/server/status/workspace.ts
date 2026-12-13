import type { Workspace, WorkspaceState } from '../../agent/workspace.ts';

// The workspace hold shown on the status page.
export function workspaceSection(workspace: Pick<Workspace, 'state'>): WorkspaceState | null {
  return workspace.state();
}
