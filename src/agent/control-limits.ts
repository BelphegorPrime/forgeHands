import { configNumber } from '../config-decoders.ts';
import type { JobStore, JobLedger } from '../store/jobs.ts';
import type { DirectConfig } from '../types.ts';
import { type Decoder, decodeIssue, decodeRecord } from '../utils/decoder.ts';

export const MAX_CONTROL_CONCURRENT = 100;
export const MAX_CONTROL_RUNS_PER_HOUR = 10000;
export const MAX_CONTROL_MINUTES = 7 * 24 * 60;

export interface RuntimeLimitValues {
  max_concurrent?: number;
  max_concurrent_per_tier?: Record<string, number>;
  max_runs_per_hour?: number;
}

export type RuntimeLimitRecord =
  | {
      action: 'set';
      at: number;
      actor: 'CONTROL_TOKEN';
      reason: string;
      expires_at: number;
      values: RuntimeLimitValues;
    }
  | { action: 'clear' | 'expire'; at: number; actor: 'CONTROL_TOKEN'; reason: string };

export function controlReason(value: unknown, token?: string | null) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.trim().length > 500 ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ||
    (token && value.includes(token))
  )
    return null;
  return value.trim();
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function integer(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;
}

export function parseLimitValues(value: unknown): RuntimeLimitValues | null {
  const values = record(value);
  if (!values || Object.keys(values).length === 0) return null;
  const parsed: RuntimeLimitValues = {};
  for (const [key, number] of Object.entries(values)) {
    if (key === 'max_concurrent' && integer(number, MAX_CONTROL_CONCURRENT)) parsed[key] = number;
    else if (key === 'max_runs_per_hour' && integer(number, MAX_CONTROL_RUNS_PER_HOUR)) parsed[key] = number;
    else if (key === 'max_concurrent_per_tier') {
      const byTier = record(number);
      if (!byTier || Object.keys(byTier).length === 0 || Object.keys(byTier).length > 100) return null;
      const tiers: [string, number][] = [];
      for (const [tier, limit] of Object.entries(byTier)) {
        if (
          !/^[\w.-]{1,80}$/.test(tier) ||
          ['__proto__', 'constructor', 'prototype'].includes(tier) ||
          !integer(limit, MAX_CONTROL_CONCURRENT)
        )
          return null;
        tiers.push([tier, limit]);
      }
      parsed[key] = Object.fromEntries(tiers);
    } else return null;
  }
  return parsed;
}

export function decodeRuntimeLimitRecord(value: unknown): RuntimeLimitRecord | null {
  const raw = record(value);
  if (
    !raw ||
    typeof raw.at !== 'number' ||
    !Number.isSafeInteger(raw.at) ||
    raw.at < 0 ||
    raw.actor !== 'CONTROL_TOKEN' ||
    controlReason(raw.reason) !== raw.reason ||
    typeof raw.reason !== 'string'
  )
    return null;
  const common = { at: raw.at, actor: raw.actor, reason: raw.reason } as const;
  if ((raw.action === 'clear' || raw.action === 'expire') && Object.keys(raw).length === 4)
    return { ...common, action: raw.action };
  const values = parseLimitValues(raw.values);
  if (
    raw.action !== 'set' ||
    !values ||
    Object.keys(raw).length !== 6 ||
    typeof raw.expires_at !== 'number' ||
    !Number.isSafeInteger(raw.expires_at) ||
    !integer((raw.expires_at - raw.at) / 60000, MAX_CONTROL_MINUTES)
  )
    return null;
  return { ...common, action: raw.action, expires_at: raw.expires_at, values };
}

export function activeRuntimeLimits(jobs: JobLedger, now: number) {
  const last = jobs.meta.control_limits;
  return last?.action === 'set' && last.expires_at > now ? last : null;
}

export function runtimeLimitSnapshot(config: DirectConfig, jobs: JobLedger, now: number) {
  const active = activeRuntimeLimits(jobs, now);
  const configured = {
    max_concurrent: config.maxConcurrent,
    max_concurrent_per_tier: config.maxConcurrentPerTier,
    max_runs_per_hour: config.maxRunsPerHour,
  };
  return {
    configured,
    effective: {
      max_concurrent: active?.values.max_concurrent ?? configured.max_concurrent,
      max_concurrent_per_tier: active?.values.max_concurrent_per_tier ?? {},
      max_runs_per_hour: active?.values.max_runs_per_hour ?? configured.max_runs_per_hour,
    },
    expires_at: active ? new Date(active.expires_at).toISOString() : null,
    last_change: jobs.meta.control_limits ?? null,
  };
}

export async function persistRuntimeLimits(jobs: JobLedger, next: RuntimeLimitRecord) {
  await jobs.commitMeta('control_limits', () => next, next.at);
}

/** The limits a control caller may override; a field that is omitted keeps its configured value. */
export type LimitOverrides = RuntimeLimitValues;

export type LimitRecord =
  | {
      action: 'set';
      overrides: LimitOverrides;
      expiresAt: number;
      changedAt: number;
      actor: 'CONTROL_TOKEN';
      reason: string;
    }
  | { action: 'clear' | 'expire'; changedAt: number; actor: 'CONTROL_TOKEN'; reason: string };

export interface LimitsSnapshot {
  configured: { max_concurrent: number; max_concurrent_per_tier: Record<string, number>; max_runs_per_hour: number };
  effective: { max_concurrent: number; max_concurrent_per_tier: Record<string, number>; max_runs_per_hour: number };
  expires_at: string | null;
}

const RESERVED_TIERS = new Set(['__proto__', 'constructor', 'prototype']);

function limitNumber(value: unknown, max: number, message: string): number {
  // The environment decoder accepts Number coercion; a JSON override must be a real number.
  if (typeof value !== 'number' || !configNumber(1, max)(value).ok) throw Error(message);
  return value;
}

function readTierOverrides(value: unknown, config: DirectConfig): Record<string, number> {
  const byTier = record(value);
  const message = 'MAX_CONCURRENT_PER_TIER must be an integer between 1 and ' + MAX_CONTROL_CONCURRENT;
  if (!byTier || Object.keys(byTier).length === 0) throw Error(message);
  const known = new Set([...config.routes.values()].map(({ tier }) => tier));
  const tiers: [string, number][] = [];
  for (const [tier, limit] of Object.entries(byTier)) {
    if (!known.has(tier) || RESERVED_TIERS.has(tier)) throw Error(message);
    tiers.push([tier, limitNumber(limit, MAX_CONTROL_CONCURRENT, message)]);
  }
  return Object.fromEntries(tiers);
}

/** Read the limit fields of a control request; omitted fields stay configured and a request without a limit is rejected. */
export function readLimitOverrides(body: Record<string, unknown>, config: DirectConfig): LimitOverrides {
  const source = record(body);
  if (!source) throw Error('a limits body must be a JSON object');
  const overrides: LimitOverrides = {};
  if (Object.hasOwn(source, 'max_concurrent'))
    overrides.max_concurrent = limitNumber(
      source.max_concurrent,
      MAX_CONTROL_CONCURRENT,
      'MAX_CONCURRENT must be an integer between 1 and ' + MAX_CONTROL_CONCURRENT,
    );
  if (Object.hasOwn(source, 'max_concurrent_per_tier'))
    overrides.max_concurrent_per_tier = readTierOverrides(source.max_concurrent_per_tier, config);
  if (Object.hasOwn(source, 'max_runs_per_hour'))
    overrides.max_runs_per_hour = limitNumber(
      source.max_runs_per_hour,
      MAX_CONTROL_RUNS_PER_HOUR,
      'MAX_RUNS_PER_HOUR must be an integer between 1 and ' + MAX_CONTROL_RUNS_PER_HOUR,
    );
  if (Object.keys(overrides).length === 0) throw Error('at least one limit must be specified');
  return overrides;
}

export const decodeLimitRecord: Decoder<LimitRecord> = (input) => {
  const raw = decodeRecord(input);
  if (!raw.ok) return raw;
  const source = raw.value;
  if (source.action !== 'set' && source.action !== 'clear' && source.action !== 'expire')
    return decodeIssue('unexpected_value', ['action']);
  if (source.actor !== 'CONTROL_TOKEN') return decodeIssue('unexpected_value', ['actor']);
  if (typeof source.reason !== 'string' || controlReason(source.reason) !== source.reason)
    return decodeIssue('invalid_format', ['reason']);
  if (typeof source.changedAt !== 'number' || !Number.isSafeInteger(source.changedAt) || source.changedAt < 0)
    return decodeIssue('invalid_format', ['changedAt']);
  const changedAt = source.changedAt;
  const reason = source.reason;
  if (source.action === 'clear' || source.action === 'expire') {
    if (Object.keys(source).length !== 4) return decodeIssue('invalid_type');
    return { ok: true, value: { action: source.action, changedAt, actor: 'CONTROL_TOKEN', reason } };
  }
  if (Object.keys(source).length !== 6) return decodeIssue('invalid_type');
  if (typeof source.expiresAt !== 'number' || !Number.isSafeInteger(source.expiresAt) || source.expiresAt <= changedAt)
    return decodeIssue('invalid_format', ['expiresAt']);
  const overrides = parseLimitValues(source.overrides);
  if (!overrides) return decodeIssue('invalid_type', ['overrides']);
  return {
    ok: true,
    value: { action: 'set', overrides, expiresAt: source.expiresAt, changedAt, actor: 'CONTROL_TOKEN', reason },
  };
};

/** The override that still applies at `now`; an expired record resolves to the configured limits before any cleanup runs. */
export function activeLimitOverride(jobs: JobLedger, now: number): Extract<LimitRecord, { action: 'set' }> | null {
  const record = jobs.meta.limit_override;
  return record?.action === 'set' && record.expiresAt > now ? record : null;
}

function configuredTiers(config: DirectConfig): Record<string, number> {
  const tiers = new Set([...config.routes.values()].map(({ tier }) => tier));
  return Object.fromEntries([...tiers].sort().map((tier) => [tier, config.maxConcurrentPerTier]));
}

/** Configured and effective limits, with the override's tiers replacing only the tiers it names. */
export function limitsSnapshot(config: DirectConfig, jobs: JobLedger, now: number): LimitsSnapshot {
  const tiers = configuredTiers(config);
  const configured = {
    max_concurrent: config.maxConcurrent,
    max_concurrent_per_tier: tiers,
    max_runs_per_hour: config.maxRunsPerHour,
  };
  const active = activeLimitOverride(jobs, now);
  return {
    configured,
    effective: {
      max_concurrent: active?.overrides.max_concurrent ?? configured.max_concurrent,
      max_concurrent_per_tier: { ...tiers, ...(active?.overrides.max_concurrent_per_tier ?? {}) },
      max_runs_per_hour: active?.overrides.max_runs_per_hour ?? configured.max_runs_per_hour,
    },
    expires_at: active ? new Date(active.expiresAt).toISOString() : null,
  };
}

/** Store the latest override or its clear/expiry audit record; `commitMeta` restores the old value when the write fails. */
export async function writeLimitRecord(jobs: JobLedger, record: LimitRecord, now: number): Promise<void> {
  await jobs.commitMeta('limit_override', () => record, now);
}

/**
 * Puts back the defaults of a runtime limit whose time is up (set by the control API or the limit override). A failed save is logged and
 * the pass goes on, as before: the next pass tries again.
 */
export async function expireControlLimits(
  jobs: JobLedger,
  logger: { error(...args: unknown[]): void; log?(...args: unknown[]): void },
  now: number,
): Promise<void> {
  const lastLimitOverride = jobs.meta.control_limits;
  if (lastLimitOverride?.action === 'set' && lastLimitOverride.expires_at <= now) {
    const expired = {
      action: 'expire' as const,
      at: now,
      actor: lastLimitOverride.actor,
      reason: lastLimitOverride.reason,
    };
    try {
      await persistRuntimeLimits(jobs, expired);
      logger.log?.('Control limits expired', expired);
    } catch {
      logger.error('Control limits expiry could not be saved');
    }
  }
  const limitOverride = jobs.meta.limit_override;
  if (limitOverride?.action === 'set' && limitOverride.expiresAt <= now) {
    const expired: LimitRecord = {
      action: 'expire',
      changedAt: now,
      actor: 'CONTROL_TOKEN',
      reason: limitOverride.reason,
    };
    try {
      await writeLimitRecord(jobs, expired, now);
      logger.log?.('Control limits expired', expired);
    } catch {
      logger.error('Control limits expiry could not be saved');
    }
  }
}
