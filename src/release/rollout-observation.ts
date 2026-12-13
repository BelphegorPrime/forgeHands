import { decodeRecord } from '../utils/decoder.ts';

const object = (value: unknown) => {
  const result = decodeRecord(value);
  return result.ok ? result.value : null;
};
const digest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const maxAgeMs = 60 * 60 * 1000;
const boundObservations = new WeakSet<object>();

export function isBoundRolloutObservation(value: unknown): boolean {
  return typeof value === 'object' && value !== null && boundObservations.has(value);
}

interface ExpectedRuntime {
  readonly tag: string;
  readonly commitSha: string;
  readonly digest: string;
  readonly configDigest: string;
  readonly platform: 'linux/amd64' | 'linux/arm64';
  readonly runId: string;
}

/**
 * Bind observations from one trusted deployment-host invocation. The host must independently
 * resolve the expected platform config digest from the verified index and measure the actual
 * container and run. This does not authenticate the caller or trust arbitrary status JSON.
 */
export function bindRolloutObservation(expected: ExpectedRuntime, value: unknown, now: number) {
  const observation = object(value);
  const before = object(observation?.before);
  const after = object(observation?.after);
  const run = object(observation?.run);

  if (
    !before ||
    !after ||
    !run ||
    !digest(expected.digest) ||
    !digest(expected.configDigest) ||
    !id(expected.runId) ||
    !id(before.containerId) ||
    !time(before.startedAt) ||
    before.containerId !== after.containerId ||
    before.startedAt !== after.startedAt ||
    before.configDigest !== expected.configDigest ||
    after.configDigest !== expected.configDigest ||
    before.platform !== expected.platform ||
    after.platform !== expected.platform ||
    run.id !== expected.runId ||
    run.containerId !== before.containerId ||
    run.result !== 'success' ||
    run.cleanup !== 'success'
  ) {
    return null;
  }

  if (
    !time(now) ||
    !time(before.observedAt) ||
    !time(after.observedAt) ||
    !time(run.startedAt) ||
    !time(run.finishedAt) ||
    before.startedAt > before.observedAt ||
    before.observedAt > run.startedAt ||
    run.startedAt >= run.finishedAt ||
    run.finishedAt > after.observedAt ||
    after.observedAt > now ||
    now - before.observedAt > maxAgeMs
  ) {
    return null;
  }

  const proof = Object.freeze({
    tag: expected.tag,
    commitSha: expected.commitSha,
    digest: expected.digest,
    runId: expected.runId,
    result: 'success',
  } as const);
  boundObservations.add(proof);
  return proof;
}
