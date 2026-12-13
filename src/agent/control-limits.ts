import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig } from '../types.ts';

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

export function parseLimitRequest(body: Record<string, unknown>, config: DirectConfig, clear: boolean) {
  const { reason, expires_in_minutes, ...rest } = body;
  const why = controlReason(reason, config.controlToken);
  if (!why) return null;
  if (clear)
    return Object.keys(rest).length === 0 && expires_in_minutes === undefined ? { reason: why, override: null } : null;
  const values = parseLimitValues(rest);
  if (!values || !integer(expires_in_minutes, MAX_CONTROL_MINUTES)) return null;
  const tiers = new Set([...config.routes.values()].map(({ tier }) => tier));
  if (Object.keys(values.max_concurrent_per_tier ?? {}).some((tier) => !tiers.has(tier))) return null;
  return { reason: why, override: { values, minutes: expires_in_minutes } };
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

export function activeRuntimeLimits(jobs: JobStore, now: number) {
  const last = jobs.meta.control_limits;
  return last?.action === 'set' && last.expires_at > now ? last : null;
}

export function runtimeLimitSnapshot(config: DirectConfig, jobs: JobStore, now: number) {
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

export async function persistRuntimeLimits(jobs: JobStore, next: RuntimeLimitRecord) {
  const previous = jobs.meta.control_limits;
  jobs.meta.control_limits = next;
  try {
    await jobs.persist(next.at);
  } catch (error) {
    if (previous) jobs.meta.control_limits = previous;
    else delete jobs.meta.control_limits;
    throw error;
  }
}
