import { randomUUID } from 'node:crypto';
import { bindRolloutObservation } from '../src/release/rollout-observation.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import { verifyPublishedRcPlatforms } from './rc-image-check.ts';

type Architecture = 'amd64' | 'arm64';
interface Policy {
  tag: string;
  commitSha: string;
  digest: string;
  architecture: Architecture;
  scenarios: readonly string[];
}
interface TrustedHost {
  /** Read the enrolled service's one running instance from a read-only deployment authority, not its /status. */
  inspect(signal: AbortSignal): Promise<unknown>;
  /** Execute only in the enrolled isolated test repository; target this immutable container ID without routing through a load balancer. */
  runSuite(target: { containerId: string; runId: string; signal: AbortSignal }): Promise<unknown>;
}
const stringId = /^[a-f0-9]{64}$/;
const sha = /^sha256:[a-f0-9]{64}$/;
const name = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/;
const clock = () => Date.now();
const object = (input: unknown) => {
  const decoded = decodeRecord(input);
  return decoded.ok ? decoded.value : null;
};
function need(condition: unknown): asserts condition {
  if (!condition) throw new Error('unverified_rollout');
}

async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          reject(new Error('rollout_observation_timed_out'));
          controller.abort();
        }, ms);
      }),
      run(controller.signal),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

/**
 * Trust begins at this host boundary. Only an authenticated host implementation may supply inspections and run results;
 * never expose this as a JSON upload endpoint. The app's previous results and user-supplied runtime claims are not inputs.
 */
export async function inspectDeployedRcOutcome(
  input: Policy,
  host: TrustedHost,
  dependencies: { send?: typeof fetch; now?: () => number; newRunId?: () => string } = {},
) {
  const now = dependencies.now ?? clock;
  try {
    const { tag, commitSha, digest, architecture } = input;
    const scenarios = new Set(input.scenarios);
    need(
      /^v\d{1,9}\.\d{1,9}\.\d{1,9}-rc\.[1-9]\d{0,8}$/.test(tag) &&
        sha.test(digest) &&
        (architecture === 'amd64' || architecture === 'arm64') &&
        scenarios.size > 0 &&
        scenarios.size <= 32 &&
        scenarios.size === input.scenarios.length &&
        [...scenarios].every((scenario) => name.test(scenario)),
    );
    const artifact = await verifyPublishedRcPlatforms(tag, commitSha, dependencies.send);
    const configDigest = artifact.platforms.find((platform) => platform.architecture === architecture)?.configDigest;
    need(artifact.digest === digest && configDigest);
    const runId = (dependencies.newRunId ?? randomUUID)();
    need(/^[A-Za-z0-9_-]{1,128}$/.test(runId));
    const platform = ('linux/' + architecture) as 'linux/amd64' | 'linux/arm64';
    const inspect = async () => {
      // Docker inspect data is obtained at the host; Config.Image is the immutable requested index and Image is the actual config ID.
      const current = object(await within(10_000, (signal) => host.inspect(signal)));
      const config = object(current?.Config);
      const state = object(current?.State);
      const id = current?.Id;
      const startedAt = typeof state?.StartedAt === 'string' ? Date.parse(state.StartedAt) : NaN;
      const observedAt = now();
      need(
        typeof id === 'string' &&
          stringId.test(id) &&
          state?.Running === true &&
          state?.Restarting === false &&
          state?.Paused === false &&
          Number.isSafeInteger(startedAt) &&
          startedAt > 0 &&
          startedAt <= observedAt &&
          config?.Image === artifact.image + '@' + digest &&
          current?.Image === configDigest &&
          current?.Platform === 'linux',
      );
      return { containerId: id, startedAt, observedAt, configDigest, platform };
    };

    const before = await inspect();
    const calledAt = now();
    const run = object(
      await within(30 * 60_000, (signal) => host.runSuite({ containerId: before.containerId, runId, signal })),
    );
    const returnedAt = now();
    need(
      run?.id === runId &&
        run.containerId === before.containerId &&
        typeof run.startedAt === 'number' &&
        Number.isSafeInteger(run.startedAt) &&
        run.startedAt >= calledAt &&
        typeof run.finishedAt === 'number' &&
        Number.isSafeInteger(run.finishedAt) &&
        run.finishedAt > run.startedAt &&
        run.finishedAt <= returnedAt &&
        run.error === null &&
        Array.isArray(run.results) &&
        run.results.length === scenarios.size,
    );
    const missing = new Set(scenarios);
    const failures: { scenario: string; reason: 'scenario_failed' | 'cleanup_failed' }[] = [];
    for (const raw of run.results) {
      const result = object(raw);
      need(
        typeof result?.scenario === 'string' &&
          missing.delete(result.scenario) &&
          typeof result.ok === 'boolean' &&
          (result.cleanup === 'ok' || result.cleanup === 'failed') &&
          result.inconclusive !== true,
      );
      if (result.ok === false) failures.push({ scenario: result.scenario, reason: 'scenario_failed' });
      if (result.cleanup === 'failed') failures.push({ scenario: result.scenario, reason: 'cleanup_failed' });
    }
    const after = await inspect();
    // Only classify a failure when the fresh suite was observed on the same immutable
    // running instance. No failure object is ever admitted to the stable-release gate.
    need(
      before.containerId === after.containerId &&
        before.startedAt === after.startedAt &&
        after.observedAt >= run.finishedAt &&
        after.observedAt - before.observedAt <= 60 * 60_000,
    );
    if (failures.length) return { status: 'failed', tag, commitSha, digest, runId, failures } as const;

    const proof = bindRolloutObservation(
      { tag, commitSha, digest, configDigest, platform, runId },
      {
        before,
        after,
        run: {
          id: runId,
          containerId: before.containerId,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          result: 'success',
          cleanup: 'success',
        },
      },
      now(),
    );
    if (proof) return { status: 'passed', proof } as const;
  } catch {
    // Infrastructure, provenance and incomplete-result failures are not test verdicts.
  }
  return { status: 'unverified' } as const;
}

export async function observeDeployedRc(...args: Parameters<typeof inspectDeployedRcOutcome>) {
  const outcome = await inspectDeployedRcOutcome(...args);
  return outcome.status === 'passed' ? outcome.proof : null;
}
