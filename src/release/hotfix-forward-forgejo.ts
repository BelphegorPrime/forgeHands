import { decodeRecord } from '../utils/decoder.ts';
import type { proposeHotfixForwardPort } from './hotfix-forward-pr.ts';

type Writer = Parameters<typeof proposeHotfixForwardPort>[0]['writer'];
const maxBody = 1024 * 1024;
const pageSize = 50;
const branchName = /^ai\/forward-[1-9]\d{0,15}$/;
const baseName = /^(?!ai\/|release\/)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const repoName = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const oid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && /[1-9a-f]/.test(value);

function need(value: unknown): asserts value {
  if (!value) throw new Error('forward_port_forgejo_evidence_unavailable');
}

function record(value: unknown) {
  const decoded = decodeRecord(value);
  need(decoded.ok);
  return decoded.value;
}

async function bodyOf(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  need(reader);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    need(response.ok);
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      need(size <= maxBody);
      chunks.push(part.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    // Don't propagate a parse or transport error that might quote remote text or credentials.
    await reader.cancel().catch(() => undefined);
    throw new Error('forward_port_forgejo_evidence_unavailable');
  } finally {
    reader.releaseLock();
  }
}

function evidenceLine(body: unknown, name: string) {
  need(typeof body === 'string');
  const matches = body.split(/\r?\n/).filter((line) => line.startsWith(name + ':'));
  need(matches.length === 1);
  const line = matches[0].slice(name.length);
  const value = line.slice(3, -1);
  need(line === ': `' + value + '`' && oid(value));
  return value;
}

/** Trust only the explicit repository/origin binding. This writer is not enabled by service startup. */
export function createForgejoHotfixForwardWriter(
  binding: { origin: string; repository: string; token: string; git: Pick<Writer, 'defaultTip' | 'ensureBranch'> },
  send: typeof fetch = fetch,
): Writer {
  const { repository, token, git } = binding;
  const origin = URL.parse(binding.origin);
  need(
    origin &&
      !origin.username &&
      !origin.password &&
      origin.pathname === '/' &&
      !origin.search &&
      !origin.hash &&
      (origin.protocol === 'https:' ||
        (origin.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port)) &&
      repoName.test(repository) &&
      /^[\x21-\x7e]{1,512}$/.test(token),
  );
  const url = new URL('/api/v1/repos/' + repository + '/', origin);

  async function request(path: string, method: 'GET' | 'POST', payload?: unknown) {
    try {
      return await send(new URL(path, url), {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { authorization: 'token ' + token, accept: 'application/json', 'content-type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    } catch {
      throw new Error('forward_port_forgejo_evidence_unavailable');
    }
  }

  async function branchTip(branch: string) {
    const data = record(await bodyOf(await request('branches/' + encodeURIComponent(branch), 'GET')));
    const id = record(data.commit).id;
    need(data.name === branch && oid(id));
    return id;
  }

  let proven: {
    source: string;
    headSha: string;
    destination: string;
    destinationSha: string;
    sourceSha: string;
  } | null = null;

  return {
    async defaultTip(requested, branch) {
      need(requested === repository && baseName.test(branch));
      const [tip, gitTip] = await Promise.all([branchTip(branch), git.defaultTip(repository, branch)]);
      need(tip === gitTip);
      return tip;
    },

    async ensureBranch(requested, plan, allowCreate) {
      need(requested === repository && branchName.test(plan.branch) && baseName.test(plan.destination));
      proven = null;
      const headSha = await git.ensureBranch(repository, plan, allowCreate);
      need(oid(headSha));
      if (allowCreate) {
        proven = {
          source: plan.branch,
          headSha,
          destination: plan.destination,
          destinationSha: plan.destinationSha,
          sourceSha: plan.sourceSha,
        };
      }
      return headSha;
    },

    async find(requested, branch) {
      need(requested === repository && branchName.test(branch));
      // Filter by head only: an existing pull to the wrong base must block, not disappear from the inventory.
      const query = new URLSearchParams({ state: 'all', head: branch, page: '1', limit: String(pageSize) });
      const response = await request('pulls?' + query, 'GET');
      const count = response.headers.get('x-total-count');
      const data = await bodyOf(response);
      need(
        Array.isArray(data) &&
          data.length < pageSize &&
          !/rel\s*=\s*(?:"[^"]*\bnext\b|next\b)/i.test(response.headers.get('link') ?? '') &&
          count !== null &&
          /^\d+$/.test(count) &&
          Number(count) === data.length,
      );
      return data.map((item) => {
        const pull = record(item);
        const head = record(pull.head);
        const base = record(pull.base);
        const headRepo = record(head.repo).full_name;
        const baseRepo = record(base.repo).full_name;
        const destination = base.ref;
        const number = pull.number;
        need(
          typeof number === 'number' &&
            Number.isSafeInteger(number) &&
            number > 0 &&
            head.ref === branch &&
            oid(head.sha) &&
            typeof destination === 'string' &&
            baseName.test(destination) &&
            typeof headRepo === 'string' &&
            headRepo.toLowerCase() === repository &&
            typeof baseRepo === 'string' &&
            baseRepo.toLowerCase() === repository &&
            (pull.state === 'open' || pull.state === 'closed') &&
            pull.draft === true,
        );
        evidenceLine(pull.body, 'Target base');
        return {
          number,
          repository,
          source: branch,
          destination,
          headSha: head.sha,
          sourceMerge: evidenceLine(pull.body, 'Source merge'),
        };
      });
    },

    async createDraft(requested, input) {
      need(requested === repository);
      const proof = proven;
      proven = null;
      need(
        proof &&
          input.source === proof.source &&
          input.destination === proof.destination &&
          input.title === 'WIP: Forward-port hotfix #' + proof.source.slice('ai/forward-'.length) &&
          Buffer.byteLength(input.body) <= 8192 &&
          evidenceLine(input.body, 'Target base') === proof.destinationSha &&
          evidenceLine(input.body, 'Source merge') === proof.sourceSha,
      );
      const [head, base] = await Promise.all([branchTip(proof.source), branchTip(proof.destination)]);
      need(head === proof.headSha && base === proof.destinationSha);
      // Forgejo creates a draft from the WIP prefix, and the caller reconciles via an independent GET.
      const response = await request('pulls', 'POST', {
        head: input.source,
        base: input.destination,
        title: input.title,
        body: input.body,
      });
      // The create response is never evidence, including when its body is omitted.
      void response.body?.cancel().catch(() => undefined);
      need(response.status === 201);
    },
  };
}
