import {
  type DeploymentDraftForge,
  type DeploymentDraftPolicy,
  proposeDeploymentDraft,
  type VerifiedReleaseReceipt,
} from '../src/release/deployment-draft.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import { gitDeploymentDraft } from './rc-deployment-git.ts';

type GitEvidence = Pick<DeploymentDraftForge, 'readFile' | 'inspectBranch' | 'createBranch'>;
const primary = 'https://git.szb.marcel.codes';
const maximum = 1024 * 1024;

function need(condition: unknown): asserts condition {
  if (!condition) throw new Error('deployment_forgejo_evidence_unavailable');
}
function row(value: unknown) {
  const decoded = decodeRecord(value);
  need(decoded.ok);
  return decoded.value;
}

async function boundedJson(response: Response): Promise<unknown> {
  const stream = response.body?.getReader();
  need(stream);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await stream.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > maximum) {
        await stream.cancel();
        throw new Error('deployment_forgejo_evidence_too_large');
      }
      chunks.push(part.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)));
  } finally {
    stream.releaseLock();
  }
}

/** Repo-scoped HTTP operations only. The caller supplies verified Git reads and a create-only ref writer for that same repo. */
export function forgejoDeploymentDraft(
  input: {
    repository: string;
    token: string;
    git: GitEvidence & { repository: string };
    npmTarget?: { branch: string; base: string };
  },
  send: typeof fetch = fetch,
): DeploymentDraftForge {
  const { repository, token, git, npmTarget } = input;
  need(
    /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository) &&
      repository === git.repository &&
      repository !== 'marcel/forgehands' &&
      token.length > 0 &&
      /^[\x21-\x7e]+$/.test(token),
  );
  const url = new URL('/api/v1/repos/' + repository.split('/').map(encodeURIComponent).join('/') + '/', primary);
  const request = (path: string, method: 'GET' | 'POST', payload?: unknown) =>
    send(new URL(path, url), {
      method,
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      headers: { authorization: 'token ' + token, 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  const sha = /^[a-f0-9]{40}$/;
  const branch = /^deploy\/release\/v\d{1,9}\.\d{1,9}\.\d{1,9}(?:-rc\.[1-9]\d{0,8})?$/;
  const baseRef = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
  const npmBranch = npmTarget?.branch;
  const npmBase = npmTarget?.base;
  if (npmTarget)
    need(
      npmBranch &&
        npmBase &&
        /^deploy\/npm\/[a-f0-9]{64}$/.test(npmBranch) &&
        baseRef.test(npmBase) &&
        !npmBase.includes('..') &&
        !/(?:\.|\.lock)$/.test(npmBase),
    );
  const allowsBase = (base: string) => (npmTarget ? base === npmBase : baseRef.test(base));
  const allowsBranch = (head: string) => (npmTarget ? head === npmBranch : branch.test(head));

  return {
    repository,
    readFile: (oid, path) => git.readFile(oid, path),
    inspectBranch: (ref) => git.inspectBranch(ref),
    createBranch: (ref, parent, path, content) => git.createBranch(ref, parent, path, content),
    async readTip(base) {
      need(allowsBase(base));
      const response = await request('branches/' + encodeURIComponent(base), 'GET');
      need(response.ok);
      const data = row(await boundedJson(response));
      const tip = row(data.commit).id;
      need(data.name === base && typeof tip === 'string' && sha.test(tip));
      return tip;
    },
    async findPulls(head, base) {
      need(allowsBranch(head) && allowsBase(base));
      const query = new URLSearchParams({ state: 'all', head, base, page: '1', limit: '50' });
      const response = await request('pulls?' + query, 'GET');
      need(response.ok);
      const result = await boundedJson(response);
      const count = response.headers.get('x-total-count');
      need(
        Array.isArray(result) &&
          result.length < 50 &&
          !/rel="?next/i.test(response.headers.get('link') ?? '') &&
          count !== null &&
          /^\d+$/.test(count) &&
          Number(count) === result.length,
      );
      return result.map((raw) => {
        const pr = row(raw);
        const prHead = row(pr.head);
        const prBase = row(pr.base);
        const headRepo = row(prHead.repo).full_name;
        const baseRepo = row(prBase.repo).full_name;
        need(
          prHead.ref === head &&
            prBase.ref === base &&
            typeof headRepo === 'string' &&
            headRepo.toLowerCase() === repository &&
            typeof baseRepo === 'string' &&
            baseRepo.toLowerCase() === repository &&
            typeof prHead.sha === 'string' &&
            sha.test(prHead.sha) &&
            (pr.state === 'open' || pr.state === 'closed') &&
            typeof pr.number === 'number' &&
            typeof pr.title === 'string' &&
            typeof pr.body === 'string' &&
            typeof pr.draft === 'boolean',
        );
        return {
          number: pr.number,
          head,
          headSha: prHead.sha,
          base,
          repository,
          title: pr.title,
          body: pr.body,
          open: pr.state === 'open',
          draft: pr.draft,
        };
      });
    },
    async createDraft({ head, base, title, body }) {
      // Forgejo v17 accepts a WIP title (not a draft parameter); the subsequent GET must confirm draft === true.
      need(allowsBranch(head) && allowsBase(base) && title.startsWith('WIP: '));
      const response = await request('pulls', 'POST', { head, base, title, body });
      await response.body?.cancel();
      need(response.status === 201);
    },
  };
}

/** Explicit publishing-step seam; this is not invoked automatically by a release record or workflow. */
export async function proposeForgejoDeployment(
  receipt: VerifiedReleaseReceipt,
  policy: DeploymentDraftPolicy,
  token: string,
) {
  if (!policy.enabled) return { status: 'disabled' } as const;
  const { repository, base } = policy;
  const git = gitDeploymentDraft({ repository, base, token });
  try {
    return await proposeDeploymentDraft(receipt, policy, forgejoDeploymentDraft({ repository, token, git }));
  } finally {
    git.close();
  }
}
