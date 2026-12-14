import { rcRolloutConfirmationTitle } from '../../release/operator-rollout.ts';
import type { Transport } from '../../types/forge.ts';
import { decodeRecord } from '../../utils/decoder.ts';

const project = 'marcel/forgehands';
const releaseBranch = /^release\/(?:rc|stable)\/(\d{1,9}\.\d{1,9}\.\d{1,9}(?:-rc\.[1-9]\d{0,8})?)$/;
const tagPattern = /^v\d{1,9}\.\d{1,9}\.\d{1,9}(?:-rc\.[1-9]\d{0,8})?$/;
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v) && /[1-9a-f]/.test(v);
const id = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const row = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const repository = (value: unknown) => {
  const name = row(value)?.full_name;
  return typeof name === 'string' ? name.toLowerCase() : null;
};
const image = 'ghcr.io/belphegorprime/forgehands';

export type ReleaseStatusRow = {
  version: string;
  state: 'preparing' | 'waiting_for_merge' | 'waiting_for_tag' | 'tagged' | 'artifact_recorded' | 'deployment_proposed';
  commit: string | null;
  pull_request: number | null;
  digest: string | null;
  deployment: { repository: string; pull_request: number } | null;
  rollout: { run: number; result: 'passed' | 'confirmation_failed' } | null;
};
export type ReleaseStatus = { available: boolean; rows: ReleaseStatusRow[] };

const pullPath = '/pulls?state=all&sort=recentupdate&limit=20';
const tagsPath = '/tags?limit=20';
const releasesPath = '/releases?draft=false&limit=20';
const runsPath = '/actions/runs?limit=20&event=workflow_dispatch&workflow_id=rc-confirm-rollout.yaml';

const item = (version: string, state: ReleaseStatusRow['state']): ReleaseStatusRow => ({
  version,
  state,
  commit: null,
  pull_request: null,
  digest: null,
  deployment: null,
  rollout: null,
});

/** A bounded, read-only view. This data is never accepted as release or rollout authorization. */
export function createForgejoReleaseStatus(call: Transport, now = Date.now) {
  let cached: { target: string | undefined; expires: number; promise: Promise<ReleaseStatus> } | undefined;
  async function load(target: string | undefined): Promise<ReleaseStatus> {
    const read = async (repo: string, path: string, runs = false) => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        // Bound the status response independently of the shared transport's own request timeout.
        const expired = new Promise<null>((resolve) => {
          deadline = setTimeout(() => resolve(null), 2500);
          deadline.unref();
        });
        const raw = await Promise.race([call(repo, 'GET', path, undefined, 512 * 1024), expired]);
        const collection = runs && !Array.isArray(raw) ? row(raw)?.workflow_runs : raw;
        return Array.isArray(collection) ? collection.slice(0, 20).map(row) : null;
      } catch {
        return null;
      } finally {
        clearTimeout(deadline);
      }
    };
    const [pulls, tags, published, runs, deployment] = await Promise.all([
      read(project, pullPath),
      read(project, tagsPath),
      read(project, releasesPath),
      read(project, runsPath, true),
      target ? read(target, pullPath) : null,
    ]);
    if (!pulls && !tags && !published) return { available: false, rows: [] };

    const rows = new Map<string, ReleaseStatusRow>();
    for (const pr of pulls ?? []) {
      const head = row(pr?.head);
      const base = row(pr?.base);
      const ref = typeof head?.ref === 'string' ? releaseBranch.exec(head.ref) : null;
      if (
        !ref ||
        !id(pr?.number) ||
        !sha(head?.sha) ||
        base?.ref !== 'master' ||
        repository(head.repo) !== project ||
        repository(base.repo) !== project ||
        head.ref !== 'release/' + (ref[1].includes('-rc.') ? 'rc/' : 'stable/') + ref[1] ||
        !(pr.state === 'open' || (pr.merged === true && sha(pr.merge_commit_sha))) ||
        rows.has(ref[1])
      )
        continue;
      const result = item(
        ref[1],
        pr.merged === true ? 'waiting_for_tag' : pr.draft === true ? 'preparing' : 'waiting_for_merge',
      );
      result.pull_request = pr.number;
      result.commit = sha(pr.merge_commit_sha) && pr.merged === true ? pr.merge_commit_sha : head.sha;
      rows.set(ref[1], result);
    }
    const tagByName = new Map<string, string>();
    const conflicting = new Set<string>();
    for (const tag of tags ?? []) {
      const name = tag?.name;
      const commit = row(tag?.commit)?.sha;
      if (typeof name !== 'string' || !tagPattern.test(name) || !sha(commit)) continue;
      if (tagByName.has(name) && tagByName.get(name) !== commit) conflicting.add(name);
      tagByName.set(name, commit);
    }
    for (const [tag, commit] of tagByName) {
      if (conflicting.has(tag)) continue;
      const version = tag.slice(1);
      const pr = rows.get(version);
      // A newer unrelated proposal with the same version must not be joined to the published tag.
      const result = pr?.state === 'waiting_for_tag' && pr.commit === commit ? pr : item(version, 'tagged');
      result.state = 'tagged';
      result.commit = commit;
      const receipts = (published ?? []).filter((entry) => entry?.tag_name === tag);
      const receipt = receipts.length === 1 ? receipts[0] : null;
      const lines = typeof receipt?.body === 'string' ? receipt.body.split('\n') : [];
      const marker = lines.filter((line) => line.startsWith('Verified image: '));
      const digest =
        marker.length === 1
          ? /^Verified image: ghcr\.io\/belphegorprime\/forgehands@(sha256:[a-f0-9]{64})$/.exec(marker[0])?.[1]
          : undefined;
      if (
        id(receipt?.id) &&
        receipt.draft === false &&
        receipt.target_commitish === commit &&
        receipt.prerelease === tag.includes('-rc.') &&
        digest &&
        lines.filter((line) => line.startsWith('Merge commit: ')).join('\n') === 'Merge commit: ' + commit
      ) {
        result.state = 'artifact_recorded';
        result.digest = digest;
        const matching = (deployment ?? []).filter((entry) => {
          const head = row(entry?.head);
          const base = row(entry?.base);
          const body = typeof entry?.body === 'string' ? entry.body.split('\n') : [];
          return (
            id(entry?.number) &&
            repository(head?.repo) === target &&
            repository(base?.repo) === target &&
            head?.ref === 'deploy/release/' + tag &&
            (entry.state === 'open' || entry.merged === true) &&
            body.includes('Verified release record: ' + receipt.id) &&
            body.includes('Release commit: ' + commit) &&
            body.includes('Verified image: ' + image + '@' + digest)
          );
        });
        if (target && matching.length === 1 && id(matching[0]?.number)) {
          result.state = 'deployment_proposed';
          result.deployment = { repository: target, pull_request: matching[0].number };
        }
        const title = rcRolloutConfirmationTitle({ repository: project, tag, commitSha: commit, digest });
        const confirmations = (runs ?? [])
          .filter(
            (run) =>
              title &&
              run?.title === title &&
              id(run.id) &&
              run.workflow_id === 'rc-confirm-rollout.yaml' &&
              run.event === 'workflow_dispatch' &&
              run.trigger_event === 'workflow_dispatch' &&
              run.prettyref === 'master' &&
              run.is_fork_pull_request === false &&
              run.is_ref_deleted === false &&
              repository(run.repository) === project,
          )
          .sort((a, b) => Number(b?.id) - Number(a?.id));
        const latest = confirmations[0];
        if (id(latest?.id) && (latest.status === 'success' || latest.status === 'failure')) {
          result.rollout = { run: latest.id, result: latest.status === 'success' ? 'passed' : 'confirmation_failed' };
        }
      }
      rows.set(version, result);
    }
    const rank = new Map(
      ['preparing', 'waiting_for_merge', 'waiting_for_tag', 'tagged', 'artifact_recorded', 'deployment_proposed'].map(
        (state, index) => [state, index],
      ),
    );
    return {
      available: true,
      rows: [...rows.values()]
        .sort(
          (a, b) =>
            (rank.get(a.state) ?? 0) - (rank.get(b.state) ?? 0) ||
            b.version.localeCompare(a.version, 'en', { numeric: true }),
        )
        .slice(0, 12),
    };
  }
  return (configuredTarget?: string) => {
    const target =
      configuredTarget &&
      configuredTarget !== project &&
      /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(configuredTarget)
        ? configuredTarget
        : undefined;
    if (cached?.target === target && cached && cached.expires > now()) return cached.promise;
    const promise = load(target);
    cached = { target, expires: now() + 30_000, promise };
    return promise;
  };
}
