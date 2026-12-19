import type { DirectConfig } from '../types.ts';
import { REVIEW_ESCALATE_LABEL } from '../types.ts';
import type { Forge } from '../types/forge.ts';

export interface LabelSpec {
  name: string;
  color: string;
}

export interface LabelSyncResult {
  /** Repository and label pairs the forge answered for, whether the label was there already or was created. */
  ensured: number;
  /** One entry per failed pair, so that a single unreachable repository does not stop the others. */
  failed: string[];
}

// The colours are the ones the code already gives these labels when it creates them on first use, so a label made at start looks the same.
const ROUTE_COLOR = '#0e8a16';
const CHANGES_COLOR = '#d4c5f9';
const BLOCKED_COLOR = '#b60205';
const HOLD_COLOR = '#fbca04';
const PLANNER_COLOR = '#5319e7';
const ESCALATE_COLOR = '#d93f0b';
const NEUTRAL_COLOR = '#cccccc';
const TICKET_COLOR = '#1d76db';
const APPROVED_COLOR = '#0e8a16';
const OPERATOR_COLOR = '#c5def5';
const SUGGESTED_COLOR = '#fef2c0';
const RELEASE_SUGGESTED = 'release-suggested';

// The labels the operator's configuration names, each once. The specific colours come first, so a route that shares a name keeps them.
export function configuredLabels(config: DirectConfig): LabelSpec[] {
  const labels = new Map<string, string>();
  const add = (name: string | null | undefined, color: string) => {
    if (name && !labels.has(name)) labels.set(name, color);
  };
  add(config.changesLabel, CHANGES_COLOR);
  add(config.blockedLabel, BLOCKED_COLOR);
  add(config.holdLabel, HOLD_COLOR);
  add(config.approvedLabel, APPROVED_COLOR);
  add(config.operatorLabel, OPERATOR_COLOR);
  add(config.splitLabel, PLANNER_COLOR);
  add(config.staleLabel, NEUTRAL_COLOR);
  add(REVIEW_ESCALATE_LABEL, ESCALATE_COLOR);
  for (const name of config.epicLabels) add(name, PLANNER_COLOR);
  for (const name of config.epicGapLabels) add(name, NEUTRAL_COLOR);
  if (config.releaseSuggestion) add(RELEASE_SUGGESTED, SUGGESTED_COLOR);
  if (config.releaseTickets) {
    add(config.releaseTickets.releaseLabel, TICKET_COLOR);
    add(config.releaseTickets.hotfixLabel, TICKET_COLOR);
  }
  for (const name of config.routes.keys()) add(name, ROUTE_COLOR);
  return [...labels].map(([name, color]) => ({ name, color }));
}

// Creates each missing label on each repository. An existing label keeps its colour and description; nothing is removed.
export async function syncConfiguredLabels(
  forge: Forge,
  repositories: Iterable<string>,
  labels: LabelSpec[],
): Promise<LabelSyncResult> {
  const result: LabelSyncResult = { ensured: 0, failed: [] };
  for (const repository of repositories) {
    for (const label of labels) {
      try {
        await forge.findOrCreateLabel(repository, label.name, label.color);
        result.ensured++;
      } catch (error) {
        result.failed.push(
          repository + ' ' + label.name + ': ' + (error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
  return result;
}
