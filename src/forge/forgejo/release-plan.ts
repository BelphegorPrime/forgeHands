import { parseSemVer } from '../../release/semver.ts';
import type { Transport } from '../../types/forge.ts';
import { decodeRecord } from '../../utils/decoder.ts';

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const repoName = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const maxBytes = 256 * 1024;
const invalid = () => new Error('release_plan_milestone_unverified');

/** Forgejo issue/milestone transport only. Authorization and durable feature selection belong to the caller. */
export function createReleasePlanForge(call: Transport) {
  const running = new Map<string, Promise<number>>();
  async function ensure(repository: string, version: string): Promise<number> {
    const path = '/milestones/' + encodeURIComponent(version);
    async function read() {
      let payload: unknown;
      try {
        payload = await call(repository, 'GET', path, undefined, maxBytes);
      } catch (error) {
        if (error instanceof Error && error.message === 'GET ' + path + ' -> HTTP 404') return null;
        throw invalid();
      }
      const raw = decodeRecord(payload);
      if (!raw.ok || raw.value.title !== version || raw.value.state !== 'open' || !positive(raw.value.id))
        throw invalid();
      return raw.value.id;
    }
    const existing = await read();
    if (existing !== null) return existing;
    let returnedId: number | null = null;
    try {
      const result = await call(repository, 'POST', '/milestones', { title: version, state: 'open' }, maxBytes);
      const raw = decodeRecord(result);
      if (raw.ok && raw.value.dry_run === true) throw new Error('release_plan_milestone_dry_run');
      if (raw.ok && raw.value.title === version && raw.value.state === 'open' && positive(raw.value.id))
        returnedId = raw.value.id;
    } catch (error) {
      if (error instanceof Error && error.message === 'release_plan_milestone_dry_run') throw error;
      // A transport failure may have happened after creation. Read back once; don't retry the write.
    }
    const verified = await read();
    if (verified === null || (returnedId !== null && returnedId !== verified)) throw invalid();
    return verified;
  }
  return {
    async ensureMilestone(repository: string, version: string) {
      const semver = parseSemVer(version);
      if (!repoName.test(repository) || !semver || semver.prerelease.length) throw invalid();
      const key = repository + ':' + version;
      const active = running.get(key);
      if (active) return active;
      const result = ensure(repository, version);
      running.set(key, result);
      try {
        return await result;
      } finally {
        running.delete(key);
      }
    },
    async createMilestonedIssue(repository: string, title: string, body: string, milestone: number) {
      if (
        !repoName.test(repository) ||
        !positive(milestone) ||
        !title.trim() ||
        title.length > 255 ||
        !body.trim() ||
        Buffer.byteLength(body) > 24_000
      )
        throw new Error('invalid_release_plan_issue');
      const payload = await call(repository, 'POST', '/issues', { title, body, milestone }, maxBytes);
      const row = decodeRecord(payload);
      const milestoneRow = row.ok ? decodeRecord(row.value.milestone) : null;
      if (
        !row.ok ||
        !positive(row.value.number) ||
        row.value.title !== title ||
        row.value.state !== 'open' ||
        row.value.pull_request != null ||
        !milestoneRow?.ok ||
        milestoneRow.value.id !== milestone
      )
        throw new Error('release_plan_issue_unverified');
      return row.value.number;
    },
  };
}
