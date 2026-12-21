// @ts-nocheck
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TicketJournal } from '#src/release/ticket-journal.js';
import { JobStore } from '#src/store/jobs.js';

const quiet = { error() {} };
const repo = 'owner/app';
const sha = 'a'.repeat(40);

async function ledgerFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'jobs.json') };
}

async function loadedStore(file) {
  const jobs = new JobStore(file, quiet);
  await jobs.load();
  return jobs;
}

function oldKey(instance, repository, tag, commitSha) {
  return createHash('sha256').update([instance, repository, tag, commitSha].join('\n')).digest('hex');
}

test('a release ticket state survives a restart through the job ledger', async (t) => {
  const { file } = await ledgerFile(t);
  const journal = new TicketJournal(await loadedStore(file));
  await journal.write('default', {
    state: 'awaiting_artifact',
    repository: repo,
    tag: 'v1.2.0',
    commitSha: sha,
    version: '1.2.0',
    pullRequest: 7,
    deadline: 1_900_000_000_000,
  });

  const after = new TicketJournal(await loadedStore(file));
  const row = await after.read('default', repo, 'v1.2.0', sha);
  assert.equal(row.state, 'awaiting_artifact');
  assert.equal(row.pullRequest, 7);
  assert.equal(row.deadline, 1_900_000_000_000);
  assert.deepEqual(
    (await after.waiting('default')).map((record) => record.tag),
    ['v1.2.0'],
  );
  assert.deepEqual(await after.waiting('other-instance'), []);
});

test('a release ticket write goes to the ledger and creates no directory beside the data file', async (t) => {
  const { dir, file } = await ledgerFile(t);
  const journal = new TicketJournal(await loadedStore(file), join(dir, 'jobs.json.release-tickets'));
  await journal.write('default', { state: 'tagged', repository: repo, tag: 'v1.2.0', commitSha: sha });
  // The ledger keeps its previous generation as jobs.json.bak; only a directory beside it is a regression.
  const entries = await readdir(dir, { withFileTypes: true });
  assert.equal(entries.filter((entry) => entry.isDirectory()).length, 0);
  assert.ok(entries.some((entry) => entry.name === 'jobs.json'));
});

test('an old release ticket directory is imported once and is not read again after the ledger moves on', async (t) => {
  const { dir, file } = await ledgerFile(t);
  const legacy = join(dir, 'jobs.json.release-tickets');
  await mkdir(legacy, { mode: 0o700 });
  await chmod(legacy, 0o700);
  const name = oldKey('default', repo, 'v1.2.0', sha) + '.json';
  const old = {
    state: 'awaiting_artifact',
    repository: repo,
    tag: 'v1.2.0',
    commitSha: sha,
    version: '1.2.0',
    updatedAt: 5,
  };
  await writeFile(join(legacy, name), JSON.stringify(old) + '\n');

  const first = new TicketJournal(await loadedStore(file), legacy);
  assert.equal((await first.read('default', repo, 'v1.2.0', sha)).state, 'awaiting_artifact');
  await first.write('default', { state: 'artifact_verified', repository: repo, tag: 'v1.2.0', commitSha: sha });

  // A restart with the old directory still present must not write the old state back over the newer one.
  const afterRestart = new TicketJournal(await loadedStore(file), legacy);
  assert.equal((await afterRestart.read('default', repo, 'v1.2.0', sha)).state, 'artifact_verified');
  assert.deepEqual(await readdir(legacy), [name]);
  assert.equal(await readFile(join(legacy, name), 'utf8'), JSON.stringify(old) + '\n');
});

test('an old release ticket that cannot be read blocks the release instead of being skipped', async (t) => {
  const { dir, file } = await ledgerFile(t);
  const legacy = join(dir, 'jobs.json.release-tickets');
  await mkdir(legacy, { mode: 0o700 });
  await writeFile(join(legacy, oldKey('default', repo, 'v1.2.0', sha) + '.json'), '{not json');
  const journal = new TicketJournal(await loadedStore(file), legacy);
  await assert.rejects(journal.read('default', repo, 'v1.2.0', sha));
  assert.equal((await stat(legacy)).isDirectory(), true);
});

test('a missing old release ticket directory has nothing to import and does not block', async (t) => {
  const { dir, file } = await ledgerFile(t);
  const journal = new TicketJournal(await loadedStore(file), join(dir, 'absent.release-tickets'));
  assert.equal(await journal.read('default', repo, 'v1.2.0', sha), null);
});
