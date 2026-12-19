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
  // Labels of one group share its base colour; each gets its own lightness step, so they stay distinct and the group still reads as one.
  const groups = new Map<string, string[]>();
  for (const [name, color] of labels) groups.set(color, [...(groups.get(color) ?? []), name]);
  const colours = new Map<string, string>();
  for (const [base, names] of groups)
    names.forEach((name, index) => colours.set(name, shadeOf(base, index - (names.length - 1) / 2)));
  return [...labels.keys()].map((name) => ({ name, color: colours.get(name) ?? labels.get(name) ?? '' }));
}

// The base colour with its lightness moved by steps of a few percent: the same hue, a slightly lighter or darker shade.
export function shadeOf(hex: string, step: number): string {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const delta = max - min;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  let hue = 0;
  if (delta !== 0) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
  }
  const moved = Math.min(0.9, Math.max(0.15, lightness + step * SHADE_STEP));
  return hslToHex((hue * 60 + 360) % 360, saturation, moved);
}

// Lightness moved per label of a group; the groups hold at most a handful of labels, so the range stays well inside the readable colours.
const SHADE_STEP = 0.05;

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lightness - chroma / 2;
  const [r, g, b] =
    hue < 60
      ? [chroma, x, 0]
      : hue < 120
        ? [x, chroma, 0]
        : hue < 180
          ? [0, chroma, x]
          : hue < 240
            ? [0, x, chroma]
            : hue < 300
              ? [x, 0, chroma]
              : [chroma, 0, x];
  return (
    '#' +
    [r, g, b]
      .map((value) =>
        Math.round((value + m) * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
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
