import type { Forge } from '../../types/forge.ts';
import { decodeRecord } from '../../utils/decoder.ts';
import type { proposeHotfixForwardPort } from './forward-pr.ts';

type Writer = Parameters<typeof proposeHotfixForwardPort>[0]['writer'];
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

function evidenceLine(body: unknown, name: string) {
  need(typeof body === 'string');
  const matches = body.split(/\r?\n/).filter((line) => line.startsWith(name + ':'));
  need(matches.length === 1);
  const line = matches[0].slice(name.length);
  const value = line.slice(3, -1);
  need(line === ': `' + value + '`' && oid(value));
  return value;
}

/** Trust only the explicit repository binding. This writer is not enabled by service startup. */
export function createForgejoHotfixForwardWriter(
  binding: { repository: string; git: Pick<Writer, 'defaultTip' | 'ensureBranch'> },
  forge: Required<Pick<Forge, 'branchTip' | 'pullsByHead' | 'createPull'>>,
): Writer {
  const { repository, git } = binding;
  need(repoName.test(repository));

  async function branchTip(branch: string) {
    const id = await forge.branchTip(repository, branch);
    need(oid(id));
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
      // The forge returns the complete list or throws, so a partial answer never reads as an empty inventory.
      const data = await forge.pullsByHead(repository, branch);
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
      // The create answer is never evidence: the caller reads the pull back through its own GET.
      await forge.createPull(repository, {
        head: input.source,
        base: input.destination,
        title: input.title,
        body: input.body,
      });
    },
  };
}
