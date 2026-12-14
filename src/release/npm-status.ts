import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { decodeRecord } from '../utils/decoder.ts';

type Outcome = 'verified' | 'blocked';
type Observation = { status: Outcome; observed_at: string };
export type NpmArtifactStatus =
  { state: 'unavailable' } | { state: 'observed'; verified: number; blocked: number; latest: Observation | null };

const eventName = /^([a-f0-9]{64})\.[a-f0-9-]{36}\.json$/;
const maxEntries = 2048;
const maxBytes = 1024;
const unavailable: NpmArtifactStatus = { state: 'unavailable' };

export const validNpmStatusDirectory = (path: string) =>
  isAbsolute(path) && path !== '/' && resolve(path) === path && !/[\x00-\x1f\x7f]/.test(path);

/** Observations only. This reader cannot attest a current tag, authorize work, or mutate the journal. */
export async function readNpmArtifactStatus(path: string): Promise<NpmArtifactStatus> {
  if (!validNpmStatusDirectory(path)) return unavailable;
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.mode & 0o077) return unavailable;
    const directory = await opendir(path);
    const latestByRelease = new Map<string, Observation>();
    let visited = 0;
    for await (const entry of directory) {
      if (++visited > maxEntries) return unavailable;
      const match = eventName.exec(entry.name);
      if (!match) continue;
      if (!entry.isFile()) return unavailable;
      const file = await open(join(path, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.mode & 0o077 || info.size > maxBytes) return unavailable;
        const buffer = Buffer.alloc(maxBytes + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== info.size || bytesRead > maxBytes) return unavailable;
        const decoded = decodeRecord(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')));
        if (!decoded.ok) return unavailable;
        const row = decoded.value;
        const timestamp = row.observedAt;
        if (
          row.kind !== 'forgehands-npm-release-status' ||
          row.schema !== 1 ||
          row.release !== match[1] ||
          typeof timestamp !== 'string' ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp) ||
          !Number.isFinite(Date.parse(timestamp)) ||
          new Date(timestamp).toISOString() !== timestamp
        )
          return unavailable;
        if (row.phase === 'deployment') continue;
        if (row.phase !== 'artifact' || (row.status !== 'verified' && row.status !== 'blocked')) return unavailable;
        const entry = { status: row.status, observed_at: timestamp } as const;
        const prior = latestByRelease.get(match[1]);
        if (!prior || newer(entry, prior)) latestByRelease.set(match[1], entry);
      } finally {
        await file.close();
      }
    }
    const result = { state: 'observed', verified: 0, blocked: 0, latest: null } as {
      state: 'observed';
      verified: number;
      blocked: number;
      latest: Observation | null;
    };
    for (const entry of latestByRelease.values()) {
      result[entry.status]++;
      if (!result.latest || newer(entry, result.latest)) result.latest = entry;
    }
    return result;
  } catch {
    return unavailable;
  }
}

// On a tied timestamp, prefer the blocked observation instead of overstating a verification.
const newer = (entry: Observation, other: Observation) =>
  entry.observed_at > other.observed_at ||
  (entry.observed_at === other.observed_at && entry.status === 'blocked' && other.status === 'verified');

export function cacheNpmArtifactStatus(path: string) {
  let pending: Promise<NpmArtifactStatus> | undefined;
  let until = 0;
  return () => {
    if (!pending || Date.now() >= until) {
      until = Number.POSITIVE_INFINITY;
      pending = readNpmArtifactStatus(path).finally(() => {
        until = Date.now() + 10_000;
      });
    }
    return pending;
  };
}
