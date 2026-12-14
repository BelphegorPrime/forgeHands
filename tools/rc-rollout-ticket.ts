import { readCappedBody } from '../src/forge/knowledge.ts';
import { decodeRecord } from '../src/utils/decoder.ts';

export const rolloutFailures = ['normal-delivery', 'revert-on-red', 'cleanup'] as const;
type Failure = (typeof rolloutFailures)[number];
export type RolloutOutcome = { kind: 'passed' } | { kind: 'failed'; failures: readonly Failure[] };

type TicketResult = {
  issue: number;
  commandId: number;
  tag: string;
  commitSha: string;
  digest: string;
  runId: string;
  approver: string;
  outcome: RolloutOutcome;
};

const row = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export function parseRolloutOutcome(tested: string | undefined, failures: string | undefined): RolloutOutcome {
  if (tested === 'true' && !failures) return { kind: 'passed' };
  const names = failures?.split(',').map((name) => name.trim());
  need(
    tested === 'false' &&
      names?.length &&
      names.length <= rolloutFailures.length &&
      new Set(names).size === names.length &&
      names.every((name) => rolloutFailures.some((allowed) => allowed === name)),
    'invalid_rollout_outcome',
  );
  return { kind: 'failed', failures: rolloutFailures.filter((name) => names.includes(name)) };
}

// Only the protected workflow calls this after Git, registry and release-receipt verification.
// The approval must name the same issue as the immutable proposal, not a mutable PR field.
export async function publishRolloutTicket(
  proof: TicketResult,
  config: { approvedIssue: string | undefined; token: string | undefined },
  send: typeof fetch = fetch,
) {
  need(
    config.approvedIssue === String(proof.issue) &&
      Number.isSafeInteger(proof.issue) &&
      proof.issue > 0 &&
      Number.isSafeInteger(proof.commandId) &&
      proof.commandId > 0 &&
      /^v\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(proof.tag) &&
      /^[a-f0-9]{40}$/.test(proof.commitSha) &&
      /^sha256:[a-f0-9]{64}$/.test(proof.digest) &&
      /^[1-9][0-9]{0,15}$/.test(proof.runId) &&
      config.token,
    'rollout_ticket_not_authorized',
  );
  const origin = 'https://git.szb.marcel.codes';
  const issuePath = '/api/v1/repos/marcel/forgehands/issues/' + proof.issue;
  const commentsPath = issuePath + '/comments';
  const request = async (path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: unknown) =>
    send(new URL(path, origin), {
      method,
      headers: { authorization: 'token ' + config.token, 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const read = async (path: string) => {
    const response = await request(path);
    need(response.ok, 'rollout_ticket_unavailable');
    const data = await readCappedBody(response, 512 * 1024);
    need(data, 'rollout_ticket_unavailable');
    return JSON.parse(new TextDecoder().decode(data)) as unknown;
  };
  const writer = row(await read('/api/v1/user'));
  need(typeof writer?.id === 'number' && Number.isSafeInteger(writer.id) && writer.id > 0, 'rollout_writer_unknown');
  const issue = async () => {
    const ticket = row(await read(issuePath));
    need(
      ticket?.number === proof.issue && !ticket.pull_request && (ticket.state === 'open' || ticket.state === 'closed'),
      'rollout_ticket_not_verified',
    );
    return ticket.state;
  };
  const marker =
    '<!-- forgehands-rollout:' +
    [
      proof.commandId,
      proof.tag,
      proof.commitSha,
      proof.digest,
      proof.outcome.kind,
      ...(proof.outcome.kind === 'failed' ? proof.outcome.failures : []),
    ].join(':') +
    ' -->';
  const comments = async () => {
    const list = await read(commentsPath);
    need(Array.isArray(list), 'rollout_ticket_unavailable');
    const checked = list.map((value: unknown) => row(value));
    const commands = checked.filter((entry) => entry?.id === proof.commandId);
    need(
      commands.length === 1 &&
        commands[0]?.body === '/forgehands release' &&
        row(commands[0]?.user)?.login === proof.approver &&
        !checked.some(
          (entry) =>
            typeof entry?.id === 'number' && entry.id > proof.commandId && entry.body === '/forgehands release',
        ),
      'release_ticket_command_not_verified',
    );
    return checked.filter(
      (entry) =>
        row(entry?.user)?.id === writer.id &&
        typeof entry?.body === 'string' &&
        entry.body.split('\n').includes(marker),
    );
  };

  const initial = await issue();
  const prior = await comments();
  need(prior.length <= 1, 'rollout_ticket_feedback_ambiguous');
  if (initial === 'closed') return prior.length ? 'already_closed' : 'closed_without_feedback';
  if (!prior.length) {
    const body = [
      marker,
      proof.outcome.kind === 'passed'
        ? 'RC rollout confirmed by the operator. All scenarios and cleanup passed.'
        : 'RC rollout failed. Operator action required; this issue remains open.',
      'Tag: `' + proof.tag + '`',
      'Git commit: `' + proof.commitSha + '`',
      'Image digest: `' + proof.digest + '`',
      'Forgejo run: `' + proof.runId + '`',
      ...(proof.outcome.kind === 'failed' ? ['Failed checks: ' + proof.outcome.failures.join(', ')] : []),
    ].join('\n\n');
    try {
      const result = await request(commentsPath, 'POST', { body });
      await result.body?.cancel();
    } catch {
      // The response can be lost after creation. Read back once instead of posting twice.
    }
    need((await comments()).length === 1, 'rollout_ticket_comment_unconfirmed');
  }
  if (proof.outcome.kind === 'failed') return 'failure_recorded';
  if ((await issue()) === 'closed') return 'already_closed';
  try {
    const result = await request(issuePath, 'PATCH', { state: 'closed' });
    await result.body?.cancel();
  } catch {
    // A replay can finish closing a ticket after a verified comment without reposting it.
  }
  need((await issue()) === 'closed', 'rollout_ticket_close_unconfirmed');
  return 'closed';
}
