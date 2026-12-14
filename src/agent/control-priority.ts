import { isDry } from '../dry.ts';
import { createConfiguredForge, createForgeWithAccess } from '../forge/index.ts';
import type { JobStore, JobLedger } from '../store/jobs.ts';
import type { Label } from '../types/forge.ts';
import type { DirectConfig, Fetch } from '../types.ts';
import { decodeRecord } from '../utils/decoder.ts';

type Action = 'raise' | 'lower' | 'reset';

const prefix = 'ForgeHands queue priority request (authenticated operator)';
const bad = (status: 400 | 404 | 409 | 502, error: string) => ({ status, body: { error } }) as const;
const ok = (result: 'applied' | 'unchanged' | 'dry_run', label: string | null) =>
  ({ status: 200, body: { result, label } }) as const;
const validNumber = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const repoName = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const safeName = (label: string) => /^[\w][\w.: -]{0,99}$/.test(label);

function readLabels(value: unknown): Label[] | null {
  if (!Array.isArray(value) || value.length > 500) return null;
  const labels = new Map<string, Label>();
  const identifiers = new Set<number>();
  for (const raw of value) {
    const row = decodeRecord(raw);
    if (!row.ok || typeof row.value.name !== 'string' || row.value.name === '' || !validNumber(row.value.id))
      return null;
    const key = row.value.name.toLowerCase();
    if (labels.has(key) || identifiers.has(row.value.id)) return null;
    identifiers.add(row.value.id);
    labels.set(key, { name: row.value.name, id: row.value.id });
  }
  return [...labels.values()];
}

function writeablePriorityLabels(config: DirectConfig): Map<string, number> {
  const policies = new Set(
    [
      ...config.routes.keys(),
      ...config.epicLabels,
      config.operatorLabel,
      config.blockedLabel,
      config.approvedLabel,
      config.holdLabel,
      config.changesLabel,
      config.splitLabel ?? '',
    ].map((label) => label.toLowerCase()),
  );
  for (const label of config.priorityLabels.keys())
    if (label.startsWith('ai:') || policies.has(label) || !safeName(label)) return new Map();
  return config.priorityLabels;
}

function readInput(
  raw: unknown,
  config: DirectConfig,
): { repository: string; issue: number; action: Action; reason: string } | null {
  const decoded = decodeRecord(raw);
  if (!decoded.ok || Object.keys(decoded.value).length !== 4) return null;
  const { repository: inputRepo, issue, action, reason } = decoded.value;
  const repository = typeof inputRepo === 'string' ? inputRepo.toLowerCase() : '';
  if (
    !repoName.test(repository) ||
    !config.allowedRepos.has(repository) ||
    !validNumber(issue) ||
    (action !== 'raise' && action !== 'lower' && action !== 'reset') ||
    typeof reason !== 'string' ||
    !reason.trim() ||
    reason.length > 500 ||
    /[\p{Cc}\p{Zl}\p{Zp}`]/u.test(reason) ||
    [config.controlToken, config.statusToken, config.priorityControl?.token, config.forgeAccess?.token].some(
      (secret) => secret && reason.includes(secret),
    )
  )
    return null;
  return { repository, issue, action, reason: reason.trim() };
}

function targetOf(choices: Map<string, number>, action: Action) {
  if (action === 'reset') return null;
  const ranked = [...choices].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
  const option = action === 'raise' ? ranked.find((entry) => entry[1] > 0) : ranked.findLast((entry) => entry[1] < 0);
  return option?.[0] ?? null;
}

// What the operator's priority path reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally.
interface Host {
  jobs: JobLedger;
  now: () => number;
  applyQueuePriority<T>(fn: () => Promise<T>): Promise<T>;
}

/** Forgejo stays authoritative. This path does not enqueue, trigger dispatch, or create labels. */
export function createQueuePriorityOperator(config: DirectConfig, host: Host, send: Fetch) {
  const enrollment = config.priorityControl;
  const primary = config.forgeAccess;
  const choices = writeablePriorityLabels(config);
  if (!enrollment || !primary || !choices.size) return null;
  // The enrollment identity writes the priority labels; the configured forge reads the ticket and its state.
  const forge = createForgeWithAccess(config, { url: primary.url, token: enrollment.token }, send);
  const primaryForge = createConfiguredForge(config, send);
  const capability = {
    raise: targetOf(choices, 'raise') !== null,
    lower: targetOf(choices, 'lower') !== null,
    reset: true,
  };
  return {
    capability,
    async change(raw: unknown) {
      const input = readInput(raw, config);
      if (!input) return bad(400, 'invalid_priority_request');
      const { repository, issue, action, reason } = input;
      const label = targetOf(choices, action);
      if (action !== 'reset' && label === null) return bad(409, 'priority_direction_not_configured');
      if (isDry(config, repository)) return ok('dry_run', label);
      const key = repository + '#' + issue;
      return host.applyQueuePriority(async () => {
        if (
          !host.jobs
            .list()
            .some(
              (job) =>
                job.event.repository.full_name.toLowerCase() === repository &&
                job.event.issue.number === issue &&
                !job.event.bot &&
                !job.event.pull_request &&
                ['queued', 'waiting', 'running'].includes(job.status),
            )
        )
          return bad(404, 'queue_ticket_not_found');

        try {
          const [actor, ordinary] = await Promise.all([forge.agentLogin?.(), primaryForge.agentLogin?.()]);
          if (actor !== enrollment.login || !ordinary || actor === ordinary)
            return bad(409, 'priority_identity_unverified');
          const ticket = await forge.getIssue(repository, issue);
          if (ticket?.number !== issue || ticket.state !== 'open' || ticket.pull_request != null)
            return bad(404, 'queue_ticket_not_found');
          const observed = readLabels(ticket.labels);
          if (!observed) return bad(502, 'priority_labels_unverified');
          const priority = (labels: Label[]) => labels.filter((entry) => choices.has(entry.name.toLowerCase()));
          const current = priority(observed);
          let target = label === null ? null : (current.find((entry) => entry.name.toLowerCase() === label) ?? null);
          if (target && label) {
            const setter = host.jobs.prioritySetters.get(key)?.[label];
            if (setter !== '@control' && !(config.humanLogin && setter === config.humanLogin.toLowerCase()))
              return bad(409, 'priority_label_already_present');
          }
          if (target ? current.length === 1 : label === null && current.length === 0) return ok('unchanged', label);

          if (label !== null && !target) {
            // Search a bounded, authenticated repository inventory. Never create a label implicitly.
            const inventory: unknown[] = [];
            for (let page = 1; page <= 10; page++) {
              const rows = await forge.labelInventoryPage?.(repository, page, 50);
              if (!Array.isArray(rows) || rows.length > 50) return bad(502, 'priority_labels_unverified');
              inventory.push(...rows);
              if (rows.length < 50) break;
              if (page === 10) return bad(502, 'priority_labels_unverified');
            }
            const known = readLabels(inventory);
            if (!known) return bad(502, 'priority_labels_unverified');
            target = known.find((entry) => entry.name.toLowerCase() === label) ?? null;
            if (!target) return bad(409, 'priority_label_not_provisioned');
          }

          // Write the reason before attempting labels. If the forge returns an uncertain write, check its state once,
          // never blindly repeat a mutation or claim success without a matching read-back.
          await forge.addComment(
            repository,
            issue,
            prefix + ': ' + action + (label ? ' (' + label + ')' : '') + '.\n\n```text\n' + reason + '\n```',
            'issue',
          );
          let acknowledgedAddition = false;
          try {
            for (const entry of current)
              if (entry.id !== target?.id) await forge.removeLabel(repository, issue, entry, 'issue');
            if (target && !current.some((entry) => entry.id === target?.id)) {
              await forge.addLabels(repository, issue, [target], 'issue');
              acknowledgedAddition = true;
            }
          } catch {
            // Forgejo may already have completed a write. Read back; do not retry it here.
          }
          const after = await forge.getIssue(repository, issue);
          const confirmed = readLabels(after?.labels);
          if (after?.number !== issue || after.state !== 'open' || after.pull_request != null || !confirmed)
            return bad(502, 'priority_change_unconfirmed');

          const afterPriority = priority(confirmed);
          const matched = target
            ? afterPriority.length === 1 && afterPriority[0].id === target.id
            : afterPriority.length === 0;
          // Preserve other (possibly concurrently verified) trigger labels. Only rewrite the priority portion of the ledger.
          const priorLabels = host.jobs.getLabels(key);
          const priorSetters = host.jobs.prioritySetters.get(key);
          const savedSetters = priorSetters && { ...priorSetters };
          const previous = host.jobs.labels.get(key);
          for (const name of choices.keys()) {
            const isPresent = afterPriority.some((entry) => entry.name.toLowerCase() === name);
            const wasPresent = current.some((entry) => entry.name.toLowerCase() === name);
            if (isPresent && matched && acknowledgedAddition && target?.name.toLowerCase() === name)
              host.jobs.setPrioritySetter(key, name, '@control');
            else if (!isPresent || !wasPresent) host.jobs.clearPrioritySetter(key, name);
          }
          host.jobs.setLabels(
            key,
            [
              ...(priorLabels ?? observed.map((entry) => entry.name)).filter(
                (name) => !choices.has(name.toLowerCase()),
              ),
              ...afterPriority.map((entry) => entry.name),
            ],
            host.now(),
          );
          try {
            await host.jobs.persist(host.now());
          } catch {
            // The forge remains authoritative; don't hold unpersisted control provenance. Preserve unrelated labels.
            if (savedSetters) host.jobs.prioritySetters.set(key, savedSetters);
            else host.jobs.prioritySetters.delete(key);
            if (previous) host.jobs.labels.set(key, previous);
            else host.jobs.labels.delete(key);
            return bad(502, 'priority_change_unconfirmed');
          }
          if (!matched) return bad(502, 'priority_change_unconfirmed');
          if (target && !acknowledgedAddition && !current.some((entry) => entry.id === target?.id))
            return bad(502, 'priority_addition_unconfirmed');
          return ok('applied', label);
        } catch {
          return bad(502, 'priority_provider_unavailable');
        }
      });
    },
  };
}
