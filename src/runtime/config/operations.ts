import { dirname, isAbsolute, normalize } from 'node:path';
import { configNumber, decodeBinaryFlag } from '../../config-decoders.ts';
import { SCENARIO_NAMES } from '../../e2e/scenarios.ts';
import type { DirectConfig, E2eConfig } from '../../types.ts';
import { REPO, positiveInt, switchDefault, wholeOf } from './primitives.ts';

// DELETE_AFTER_DAYS and DELETE_FAILED_AFTER_DAYS: whole days, 0 = off (DELETE_FAILED_AFTER_DAYS: 0 means the DELETE_AFTER_DAYS value).
export function deleteDays(value: string | undefined, name: string): number {
  if (value === undefined || value === '') return 0;
  const decoded = configNumber(0, 3650)(value);
  if (!decoded.ok) throw new Error(name + ' must be an integer between 0 and 3650');
  return decoded.value;
}

export function archiveDays(value: string | undefined): number {
  if (value === undefined || value === '') return 7;
  const decoded = configNumber(0, 3650)(value);
  if (!decoded.ok) throw new Error('ARCHIVE_AFTER_DAYS must be an integer between 0 and 3650');
  return decoded.value;
}

// WORKSPACE_CLEANUP_DIR: the host directory the OpenHands workspace is mounted from, as this container sees it. Empty switches the cleanup
// off. It must be an absolute path that is not the root: a cleanup that deletes below "/" would be a disaster, so that is a start error.
export function cleanupDirOf(value: string | undefined): string | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  if (!isAbsolute(text))
    throw new Error(
      'WORKSPACE_CLEANUP_DIR must be an absolute path (the directory as this container sees it), got a relative one',
    );
  const dir = normalize(text).replace(/(.)\/+$/, '$1');
  if (dirname(dir) === dir) throw new Error('WORKSPACE_CLEANUP_DIR must not be the root directory');
  return dir;
}

// Hours of the cleanup settings: a number of hours, 0 included, at most a year.
export function hoursOf(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  const decoded = configNumber(0, 8760, false)(value);
  if (!decoded.ok) throw new Error(name + ' must be a number of hours between 0 and 8760');
  return decoded.value;
}

// DISK_WARN_PERCENT (an integer from 0 to 100, 0 = off) and DISK_MIN_FREE_GB (a number of gigabytes, 0 = off).
export function diskPercentOf(value: string | undefined): number {
  if (value === undefined || value === '') return 85;
  if (!/^\d{1,3}$/.test(value) || Number(value) > 100)
    throw new Error('DISK_WARN_PERCENT must be an integer between 0 and 100');
  return Number(value);
}
export function diskFreeGbOf(value: string | undefined): number {
  if (value === undefined || value === '') return 3;
  const decoded = configNumber(0, 100000, false)(value);
  if (!decoded.ok) throw new Error('DISK_MIN_FREE_GB must be a number of gigabytes between 0 and 100000');
  return decoded.value;
}

// PROVIDER_BLOCK_RELEASE is a 0/1 switch (on by default). The sweep limit, quiet minutes and releases per block are whole numbers
// within the bounds the README gives; the quiet minutes are returned as milliseconds.
export function providerBlocksOf(env: NodeJS.ProcessEnv): DirectConfig['providerBlocks'] {
  return {
    release: switchDefault(env.PROVIDER_BLOCK_RELEASE, true, 'PROVIDER_BLOCK_RELEASE'),
    sweepLimit: positiveInt(env.PROVIDER_BLOCK_SWEEP_LIMIT, 5, 'PROVIDER_BLOCK_SWEEP_LIMIT', 20) as number,
    quietMs: wholeOf(env.PROVIDER_BLOCK_QUIET_MINUTES, 120, 'PROVIDER_BLOCK_QUIET_MINUTES', 10080) * 60000,
    maxReleases: positiveInt(env.PROVIDER_BLOCK_MAX_RELEASES, 2, 'PROVIDER_BLOCK_MAX_RELEASES', 5) as number,
  };
}

// OPERATOR_LABEL: a label name of at most 50 characters (Forgejo's limit) without a comma (the label lists of the prompts are comma separated).
export function operatorLabelOf(value: string | undefined): string {
  const name = value?.trim() || 'needs:operator';
  if (name.length > 50 || name.includes(','))
    throw new Error('OPERATOR_LABEL must be a label name of at most 50 characters without a comma');
  return name;
}

export function remindDays(value: string | undefined): number {
  if (value === undefined || value === '') return 0;
  const decoded = configNumber(0, 365)(value);
  if (!decoded.ok) throw new Error('REMIND_AFTER_DAYS must be an integer between 0 and 365');
  return decoded.value;
}

// The end-to-end suite (src/e2e). E2E_REPO names the test repository; unset, the suite is off and nothing else is read. It needs the forge
// (FORGE_URL, FORGE_TOKEN) to read and write the test repository, and it must be one of ALLOWED_REPOS, so that the forge's webhooks reach it.
export function parseE2e(env: NodeJS.ProcessEnv, allowed: Set<string>, forgeReady: boolean): E2eConfig {
  const repository = (env.E2E_REPO || '').trim().toLowerCase() || null;
  const names = (env.E2E_SCENARIOS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!SCENARIO_NAMES.includes(name))
      throw new Error('E2E_SCENARIOS: ' + name + ' is no scenario (known: ' + SCENARIO_NAMES.join(', ') + ')');
  }
  // Minutes for one scenario (cleanup not included): a worker run takes long, so the default is generous.
  const timeoutMinutes = positiveInt(env.E2E_TIMEOUT_MINUTES, 90, 'E2E_TIMEOUT_MINUTES', 1440) as number;
  // Minutes a ticket of the suite may wait queued (other runs first) before its run is counted as never started: queueing is not a run.
  const queueMinutes = positiveInt(env.E2E_QUEUE_MINUTES, 60, 'E2E_QUEUE_MINUTES', 1440) as number;
  if (repository) {
    if (!REPO.test(repository)) throw new Error('E2E_REPO must be owner/repository, got ' + repository);
    if (!allowed.has(repository)) throw new Error('E2E_REPO ' + repository + ' is not in ALLOWED_REPOS');
    if (!forgeReady)
      throw new Error(
        'E2E_REPO needs FORGE_URL and FORGE_TOKEN (or FORGEJO_URL and FORGEJO_TOKEN) to drive the test repository',
      );
  }
  return { repository, scenarios: names.length ? names : null, timeoutMinutes, queueMinutes };
}

// STATUS_PUBLIC: a 0/1 switch that is off unless set to 1; any other value is a mistake worth a clear message.
export function statusPublicOf(value: string | undefined): boolean {
  return switchDefault(value, false, 'STATUS_PUBLIC');
}

// A 0/1 switch that is on unless set to 0; any other value is a mistake worth a clear message.
export function reviewSwitch(value: string | undefined): boolean {
  return switchDefault(value, true, 'REVIEW_WITHOUT_CI');
}

// CHECKS_FROM_CI: a 0/1 switch that is on unless set to 0; any other value is a mistake worth a clear message.
export function checksFromCiOf(value: string | undefined): boolean {
  return switchDefault(value, true, 'CHECKS_FROM_CI');
}

// TICKET_PREFLIGHT: 1 (default) or 0; any other value is a mistake worth a clear message.
export function ticketPreflightOf(value: string | undefined): boolean {
  if (value === undefined || value === '') return true;
  const decoded = decodeBinaryFlag(value);
  if (!decoded.ok) throw new Error('TICKET_PREFLIGHT must be 1 or 0');
  return decoded.value;
}

// TICKET_PREFLIGHT_BLOCK: a comma list of the rule numbers 1 to 4 whose findings reject a ticket, sorted; `none` for no rule. Unset or blank is
// the default 2,3. Any other value is a mistake worth a clear message.
export function ticketPreflightBlockOf(value: string | undefined): number[] {
  if (value === undefined || value.trim() === '') return [2, 3];
  if (value.trim() === 'none') return [];
  const rules = value.split(',').map((entry) => entry.trim());
  if (!rules.every((entry) => /^[1-4]$/.test(entry))) {
    throw new Error(
      'TICKET_PREFLIGHT_BLOCK must be a comma list of rule numbers from 1 to 4 (or none), default 2,3; got ' +
        JSON.stringify(value),
    );
  }
  return [...new Set(rules.map(Number))].sort((a, b) => a - b);
}

// FAILURE_ESCALATE: a 0/1 switch that is on unless set to 0; any other value is a mistake worth a clear message.
export function failureEscalateOf(value: string | undefined): boolean {
  return switchDefault(value, true, 'FAILURE_ESCALATE');
}

// REVERT_RATE_ALERT: a percentage from 0 (off) to 100, default off; a decimal share is allowed (0.5).
export function revertRateAlertOf(value: string | undefined): number {
  if (value === undefined || value === '') return 0;
  const decoded = configNumber(0, 100, false)(value);
  if (!decoded.ok) throw new Error('REVERT_RATE_ALERT must be a percentage from 0 (off) to 100');
  return decoded.value;
}

// NUDGE_AT_PERCENT: an integer from 0 (off) to 95, default 65.
export function nudgePercentOf(value: string | undefined): number {
  if (value === undefined || value === '') return 65;
  if (!/^\d{1,2}$/.test(value) || Number(value) > 95)
    throw new Error('NUDGE_AT_PERCENT must be an integer from 0 (off) to 95');
  return Number(value);
}

// NUDGE_TIMEOUT_SECONDS: an integer from 10 to 600, default 180; returned in milliseconds.
export function nudgeTimeoutOf(value: string | undefined): number {
  if (value === undefined || value === '') return 180000;
  if (!/^\d{1,3}$/.test(value) || Number(value) < 10 || Number(value) > 600)
    throw new Error('NUDGE_TIMEOUT_SECONDS must be an integer from 10 to 600');
  return Number(value) * 1000;
}

// NUDGE_MESSAGE: the text of the nudge (unset or empty: the default text). At most 2000 characters.
export function nudgeMessageOf(value: string | undefined): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (text.length > 2000) throw new Error('NUDGE_MESSAGE must be at most 2000 characters');
  return text;
}

// COMMENT_RESTARTS: 0 to 100, default 2; 0 switches the comment restarts off.
export function commentRestartsOf(value: string | undefined): number {
  if (value === undefined || value === '') return 2;
  if (!/^\d{1,3}$/.test(value) || Number(value) > 100)
    throw new Error('COMMENT_RESTARTS must be an integer between 0 and 100');
  return Number(value);
}

export function parseRunHistory(env: NodeJS.ProcessEnv) {
  const runHistory = env.RUN_HISTORY;
  if (runHistory !== undefined && runHistory !== '0' && runHistory !== '1')
    throw new Error('RUN_HISTORY must be 1 or 0');
  const runHistoryParentContext = env.RUN_HISTORY_PARENT_CONTEXT;
  if (runHistoryParentContext !== undefined && runHistoryParentContext !== '0' && runHistoryParentContext !== '1')
    throw new Error('RUN_HISTORY_PARENT_CONTEXT must be 1 or 0');
  const historyDays = env.RUN_HISTORY_DAYS ?? '90';
  const runHistoryDays = Number(historyDays);
  if (!historyDays || /[^0-9]/.test(historyDays) || runHistoryDays < 0 || runHistoryDays > 3650)
    throw new Error('RUN_HISTORY_DAYS must be a whole number from 0 to 3650');
  const runHistoryTicketSnapshot = env.RUN_HISTORY_TICKET_SNAPSHOT;
  if (runHistoryTicketSnapshot !== undefined && runHistoryTicketSnapshot !== '0' && runHistoryTicketSnapshot !== '1')
    throw new Error('RUN_HISTORY_TICKET_SNAPSHOT must be 1 or 0');
  return {
    runHistory: runHistory === '1',
    runHistoryParentContext: runHistoryParentContext === '1',
    runHistoryDays,
    runHistoryTicketSnapshot: runHistoryTicketSnapshot === '1',
  };
}
