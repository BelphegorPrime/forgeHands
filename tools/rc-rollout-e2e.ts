import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inspectDeployedRcOutcome } from './rc-rollout-observe.ts';

const scenarios = ['normal-delivery', 'revert-on-red'] as const;
const hexId = /^[a-f0-9]{64}$/;
const repositoryName = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const exec = promisify(execFile);

// Executed in the named container. The bearer never leaves the container or appears in argv/stdout.
const localRequest = String.raw`
const [method, repo] = process.argv.slice(1);
const sameRepo = (value) => value?.trim().toLowerCase() === repo;
const allowed = (process.env.ALLOWED_REPOS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const port = process.env.PORT ?? '8080';
if (!sameRepo(process.env.E2E_REPO) || allowed.length !== 1 || allowed[0] !== repo ||
    !process.env.STATUS_TOKEN || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) process.exit(1);
const path = method === 'POST' ? '/e2e/run' : '/status.json';
const response = await fetch('http://127.0.0.1:' + port + path, {
  method, redirect: 'error', signal: AbortSignal.timeout(8000),
  headers: { authorization: 'Bearer ' + process.env.STATUS_TOKEN }
});
const body = await response.json();
const e2e = body.e2e;
if (method === 'POST') {
  console.log(JSON.stringify({ status: response.status, scenarios: body.scenarios }));
} else {
  console.log(JSON.stringify({status: response.status, e2e: e2e && {
    repository: e2e.repository, version: e2e.version, scenarios: e2e.scenarios, running: e2e.running,
    last: e2e.last && {version: e2e.last.version, at: e2e.last.at, trigger: e2e.last.trigger,
      error: e2e.last.error === null ? null : 'failed',
      results: e2e.last.results?.map(({scenario, at, ok, cleanup}) => ({scenario, at, ok, cleanup}))}
  }}));
}
`;
const docker = async (args: string[], signal: AbortSignal): Promise<unknown> => {
  const { stdout } = await exec('docker', args, { timeout: 12_000, maxBuffer: 64 * 1024, signal });
  return JSON.parse(stdout);
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const timestamp = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : NaN);
function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error('rc_e2e_unverified');
}
const exactScenarios = (value: unknown) =>
  Array.isArray(value) && value.length === scenarios.length && scenarios.every((name) => value.includes(name));

type Request = (method: 'GET' | 'POST') => Promise<unknown>;

export async function collectRcSuite(
  request: Request,
  identity: { repository: string; version: string; containerId: string; runId: string },
  wait: () => Promise<unknown>,
  now = Date.now,
) {
  const status = async () => {
    const response = asRecord(await request('GET'));
    const e2e = asRecord(response?.e2e);
    requireEvidence(
      response?.status === 200 &&
        e2e?.repository === identity.repository &&
        e2e.version === identity.version &&
        exactScenarios(e2e.scenarios) &&
        (e2e.running === null || asRecord(e2e.running)),
    );
    return e2e;
  };
  const old = await status();
  requireEvidence(old.running === null);
  const oldAt = old.last === null ? 0 : timestamp(asRecord(old.last)?.at);
  requireEvidence(Number.isFinite(oldAt));
  const requestedAt = now();
  const accepted = asRecord(await request('POST'));
  requireEvidence(accepted?.status === 202 && exactScenarios(accepted.scenarios));
  let startedAt: number | undefined;
  for (;;) {
    const snapshot = await status();
    const running = asRecord(snapshot.running);
    if (running) {
      const since = timestamp(running.since);
      requireEvidence(
        running.trigger === 'manual' &&
          since >= requestedAt &&
          since <= now() &&
          (startedAt === undefined || startedAt === since),
      );
      startedAt = since;
    } else {
      const result = asRecord(snapshot.last);
      const finishedAt = timestamp(result?.at);
      if (finishedAt > oldAt) {
        const started = startedAt;
        requireEvidence(
          started !== undefined &&
            result?.version === identity.version &&
            result.trigger === 'manual' &&
            result.error === null &&
            finishedAt >= started &&
            finishedAt <= now() &&
            Array.isArray(result.results),
        );
        requireEvidence(
          result.results.every((raw) => {
            const scenario = asRecord(raw);
            const ended = timestamp(scenario?.at);
            return ended >= started && ended <= finishedAt;
          }),
        );
        return {
          id: identity.runId,
          containerId: identity.containerId,
          startedAt: started,
          finishedAt,
          error: result.error,
          results: result.results,
        };
      }
      requireEvidence(startedAt === undefined);
    }
    await wait();
  }
}

export async function inspectRcRolloutE2e(
  args: readonly string[],
  execDocker = docker,
  send?: typeof fetch,
  timing: { now?: () => number; wait?: (signal: AbortSignal) => Promise<unknown> } = {},
) {
  const [flag, containerId, repository, tag, commitSha, digest, arch, extra] = args;
  requireEvidence(
    flag === '--isolated-test-container' &&
      containerId &&
      hexId.test(containerId) &&
      repository &&
      repositoryName.test(repository) &&
      tag &&
      commitSha &&
      digest &&
      (arch === 'amd64' || arch === 'arm64') &&
      !extra,
  );
  const inspectFormat =
    '{"Id":{{json .Id}},"Image":{{json .Image}},"Platform":{{json .Platform}},"State":{{json .State}},"Config":{"Image":{{json .Config.Image}}}}';
  return inspectDeployedRcOutcome(
    { tag, commitSha, digest, architecture: arch, scenarios },
    {
      inspect: (signal) =>
        execDocker(['inspect', '--type', 'container', '--format', inspectFormat, containerId], signal),
      runSuite: (target) => {
        requireEvidence(target.containerId === containerId);
        return collectRcSuite(
          (method) =>
            execDocker(
              ['exec', containerId, 'node', '--input-type=module', '-e', localRequest, method, repository],
              target.signal,
            ),
          { ...target, repository, version: tag.slice(1) },
          () => timing.wait?.(target.signal) ?? sleep(2000, undefined, { signal: target.signal }),
          timing.now,
        );
      },
    },
    { send, now: timing.now },
  );
}

export async function runRcRolloutE2e(...args: Parameters<typeof inspectRcRolloutE2e>) {
  const outcome = await inspectRcRolloutE2e(...args);
  return outcome.status === 'passed' ? outcome.proof : null;
}

if (import.meta.main) {
  try {
    const outcome = await inspectRcRolloutE2e(process.argv.slice(2));
    if (outcome.status === 'failed') {
      process.stdout.write(JSON.stringify({ ...outcome, kind: 'operator-e2e-observation' }) + '\n');
      process.exitCode = 1;
    } else {
      requireEvidence(outcome.status === 'passed');
      process.stdout.write(
        JSON.stringify({ status: 'passed', kind: 'operator-e2e-observation', evidence: outcome.proof }) + '\n',
      );
    }
  } catch {
    process.stderr.write(
      'RC E2E not verified. Use --isolated-test-container CONTAINER_ID TEST_REPO RC_TAG RC_COMMIT OCI_DIGEST amd64|arm64. Do not retry until you know whether the test is still running.\n',
    );
    process.exitCode = 1;
  }
}
