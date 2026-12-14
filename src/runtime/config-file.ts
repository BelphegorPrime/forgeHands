import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const MAX_CONFIG_BYTES = 256 * 1024;
// Explicit allowlist: this file is for settings, not for direct or dynamically named secrets.
const fileSettings = new Set([
  'AGENT_SECRETS',
  'ALLOWED_REPOS',
  'ALLOWED_SENDERS',
  'APPROVAL_GRACE_SECONDS',
  'APPROVED_LABEL',
  'ARCHIVE_AFTER_DAYS',
  'ATTEMPT_PUBLIC_MODELS',
  'BLOCKED_LABEL',
  'BOT_AUTHORS',
  'BOT_BRANCH_PREFIXES',
  'BOT_FIX_ROUNDS',
  'BOT_REPOS',
  'BRANCH_UPDATE_DELAY_SECONDS',
  'BRANCH_UPDATE_MIN_INTERVAL_MINUTES',
  'CHECKS_FROM_CI',
  'COMMENT_RESTARTS',
  'CONFLICT_ROUNDS',
  'DELETE_AFTER_DAYS',
  'DELETE_FAILED_AFTER_DAYS',
  'DISK_MIN_FREE_GB',
  'DISK_WARN_PERCENT',
  'DRY_RUN',
  'DRY_RUN_REPOS',
  'E2E_QUEUE_MINUTES',
  'E2E_REPO',
  'E2E_SCENARIOS',
  'E2E_TIMEOUT_MINUTES',
  'EPIC_CLOSE_HOLD_REPOS',
  'EPIC_GAP_LABELS',
  'EPIC_GAP_MAX_TICKETS',
  'EPIC_GAP_REPLAN',
  'EPIC_GAP_STALL_MINUTES',
  'EPIC_LABEL',
  'EPIC_MANAGED_REPOS',
  'EPIC_REVIEWERS',
  'ERROR_RETRIES',
  'ESCALATE_FROM_ROUND',
  'FAILURE_ESCALATE',
  'FORGE',
  'FORGEJO_HOTFIX_HOLD_FROM',
  'FORGEJO_HOTFIX_STAGE_FROM',
  'FORGEJO_HOTFIX_STAGE_ROUTE',
  'FORGEJO_RELEASE_COMMAND_RECORD',
  'FORGEJO_RELEASE_HOLD_FROM',
  'FORGEJO_RELEASE_PLAN_FROM',
  'FORGEJO_RELEASE_PLAN_PROFILE',
  'FORGEJO_RELEASE_PROPOSAL_FROM',
  'FORGE_URL',
  'HOLD_LABEL',
  'HOST',
  'HUMAN_LOGIN',
  'HUMAN_MENTION',
  'IDLE_ALERT_HOURS',
  'LABEL_ROUTES',
  'LEDGER_SYNC_HOURS',
  'MAX_CONCURRENT',
  'MAX_CONCURRENT_PER_TIER',
  'MAX_ROUNDS',
  'MAX_RUNS_PER_HOUR',
  'MAX_RUN_MINUTES',
  'MERGE_METHOD',
  'MERGE_POLICY',
  'MIN_REVIEW_CHARS',
  'NOTIFY_DIGEST',
  'NOTIFY_IMMEDIATE',
  'NOTIFY_LANGUAGE',
  'NOTIFY_TIMEZONE',
  'NOTIFY_WEBHOOK_URL',
  'NUDGE_AT_PERCENT',
  'NUDGE_MESSAGE',
  'NUDGE_TIMEOUT_SECONDS',
  'OPENHANDS_API_URL',
  'OPENHANDS_WEBHOOK_URL',
  'OPERATOR_LABEL',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_EXPORTER_OTLP_TIMEOUT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
  'OTEL_EXPORTER_OTLP_TRACES_TIMEOUT',
  'OTEL_SDK_DISABLED',
  'OTEL_TRACES_EXPORTER',
  'PAUSE_RESUMES',
  'PLAN_ANSWER_RESTARTS',
  'PORT',
  'PRIORITY_AGING_HOURS',
  'PRIORITY_CONTROL_LOGIN',
  'PRIORITY_INHERIT',
  'PRIORITY_LABELS',
  'QUOTA_GIVE_UP_HOURS',
  'QUOTA_HOLD_MAX_HOURS',
  'RECURRING_REASON_MIN',
  'RELEASE_ALLOWED_SENDERS',
  'RELEASE_REPOS',
  'REMIND_AFTER_DAYS',
  'REMIND_MAX',
  'REPO_WEIGHTS',
  'REQUIRED_APPROVALS',
  'RERUN_TIMEOUT_MINUTES',
  'RESUME_ATTEMPTS',
  'REVERT_ON_RED',
  'REVERT_RATE_ALERT',
  'REVERT_RATE_MIN_MERGES',
  'REVERT_RETRIES',
  'REVERT_WINDOW_MINUTES',
  'REVIEW_SWEEP_MINUTES',
  'REVIEW_WITHOUT_CI',
  'RUN_HISTORY',
  'RUN_HISTORY_DAYS',
  'RUN_HISTORY_PARENT_CONTEXT',
  'RUN_HISTORY_TICKET_SNAPSHOT',
  'SECURITY_REVIEWERS',
  'SMTP_CA_FILE',
  'SMTP_FROM',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURITY',
  'SMTP_TLS_VERIFY',
  'SMTP_TO',
  'SPLIT_DEPTH',
  'SPLIT_LABEL',
  'STALE_LABEL',
  'STALL_ALERT_MINUTES',
  'STATUS_HIDE_DAYS',
  'STATUS_PUBLIC',
  'STUCK_PR_MINUTES',
  'TICKET_PREFLIGHT',
  'TICKET_PREFLIGHT_BLOCK',
  'TICKET_STALL_MINUTES',
  'TWO_KEYS_DAILY_LIMIT',
  'TWO_KEYS_HOLD_MINUTES',
  'UPDATE_BRANCHES',
  'VERDICT_SOURCE',
  'WAIT_FOR_SAME_FILES',
  'WORKSPACE_CLEANUP_DIR',
  'WORKSPACE_CLEANUP_DRY',
  'WORKSPACE_DIR',
  'WORKSPACE_KEEP_FAILED_HOURS',
  'WORKSPACE_KEEP_HOURS',
  'WORKSPACE_ORPHAN_HOURS',
]);
const objectSettings = new Set(['EPIC_REVIEWERS', 'LABEL_ROUTES', 'MERGE_POLICY', 'PRIORITY_LABELS', 'REPO_WEIGHTS']);

type ConfigFile = { dataDirectory?: string; settings: NodeJS.ProcessEnv };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const defaults = { version: 1, settings: { FORGE: 'forgejo', HOST: '0.0.0.0', PORT: 8080, STATUS_PUBLIC: false } };

function bootstrap(path: string): void {
  const temp = join(dirname(resolve(path)), '.forgehands-config-' + randomUUID() + '.tmp');
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(defaults, null, 2) + '\n');
    fsyncSync(fd);
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } catch {
    throw new Error(
      'FORGEHANDS_CONFIG_FILE is missing and could not be created; mount its existing directory writable for the first start',
    );
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      rmSync(temp, { force: true });
    }
  }
}

function readBounded(path: string): string {
  let fd: number | undefined;
  try {
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      bootstrap(path);
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    }
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error();
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    for (;;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      offset += n;
      if (offset > MAX_CONFIG_BYTES) throw new Error();
      if (!n) return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('FORGEHANDS_CONFIG_FILE is missing')) throw error;
    throw new Error('FORGEHANDS_CONFIG_FILE must be a readable regular UTF-8 file of at most 256 KiB');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readConfigFile(path: string): ConfigFile {
  let raw: unknown;
  const text = readBounded(path);
  try {
    raw = JSON.parse(text);
  } catch {
    // JSON parser errors can quote input, including a mistakenly pasted credential.
    throw new Error('FORGEHANDS_CONFIG_FILE must contain valid JSON');
  }
  if (
    !record(raw) ||
    raw.version !== 1 ||
    !record(raw.settings) ||
    Object.keys(raw).some((key) => !['version', 'dataDirectory', 'settings'].includes(key))
  )
    throw new Error('FORGEHANDS_CONFIG_FILE requires version 1 and a settings object; dataDirectory is optional');
  const dataDirectory = raw.dataDirectory;
  if (
    dataDirectory !== undefined &&
    (typeof dataDirectory !== 'string' || !isAbsolute(dataDirectory) || dataDirectory.includes('\0'))
  )
    throw new Error('dataDirectory must be an absolute path');
  const settings: NodeJS.ProcessEnv = Object.create(null);
  for (const [name, value] of Object.entries(raw.settings)) {
    if (!fileSettings.has(name))
      throw new Error(
        'FORGEHANDS_CONFIG_FILE contains an unsupported setting; keep credentials and legacy path overrides in the environment',
      );
    if (typeof value === 'string') settings[name] = value;
    else if (typeof value === 'boolean')
      settings[name] = name === 'OTEL_SDK_DISABLED' ? String(value) : value ? '1' : '0';
    else if (typeof value === 'number' && Number.isFinite(value)) settings[name] = String(value);
    else if (objectSettings.has(name) && (record(value) || Array.isArray(value)))
      settings[name] = JSON.stringify(value);
    else throw new Error(name + ' has an unsupported value type in FORGEHANDS_CONFIG_FILE');
  }
  return { dataDirectory, settings };
}
