// @ts-nocheck -- the fixtures are deliberately loose, like direct-security-review
// DOCUMENTATION_DRIFT_REPORT (#1617): a green pull request that changes mapped files but not their document gets one comment, and nothing else.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { documentationCheck, mappedDocuments } from '#src/agent/documentation-check.js';
import { loadConfig } from '#src/config.js';
import { parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { CheckRegistry, createCheckRegistry } from '#src/runtime/extensions.js';
import { API, buildSensitive, ciEvent, ctx, env, event, withMerge } from './helpers/direct.ts';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const CONTRACT = '.forgehands/contract.yaml';
const MAPPING = 'version: 1\ndocumentation:\n  - path: README.md\n    covers: [src/config.ts, src/runtime]\n';

async function drift(
  files,
  { on = '1', contract = MAPPING, existing = ['README.md'], pull = {}, renamed, checks, profiles } = {},
) {
  const built = await buildSensitive(files, { extra: { DOCUMENTATION_DRIFT_REPORT: on }, checks });
  if (profiles) built.dispatcher.config.factoryProfiles = profiles;
  const { dispatcher } = built;
  const live = {
    state: 'open',
    merged: false,
    labels: [],
    head: { ref: 'ai/issue-26', sha: HEAD },
    base: { ref: 'main', sha: BASE },
    ...pull,
  };
  const reads = [];
  dispatcher.forge.getPull = async () => structuredClone(live);
  dispatcher.merger.forge.commitStatus = async () => ({ state: 'success', total_count: 2 });
  if (renamed) dispatcher.merger.forge.pullFiles = async () => [renamed];
  dispatcher.forge.readFile = async (_repository, path, ref) => {
    reads.push(path + '@' + ref);
    if (contract instanceof Error) throw contract;
    const text = path === CONTRACT && ref === BASE ? contract : existing.includes(path) && ref === HEAD ? 'text' : null;
    return text === null ? null : { sha: 'c'.repeat(40), content: Buffer.from(text).toString('base64') };
  };
  const comments = () =>
    built.forgejo.calls
      .filter((call) => call.method === 'POST' && call.path === API + '/issues/34/comments')
      .map((call) => call.body.body)
      .filter((body) => body.includes('documentation may need'));
  return { ...built, live, reads, comments, event: ciEvent('success', { sha: HEAD }) };
}

test('documentation drift: it is off by default, and then nothing is read', async () => {
  assert.equal(loadConfig(env(withMerge())).documentationDriftReport, false);
  assert.throws(
    () => loadConfig(env(withMerge({ DOCUMENTATION_DRIFT_REPORT: 'yes' }))),
    /DOCUMENTATION_DRIFT_REPORT must be 0 or 1/,
  );
  const t = await drift(['src/config.ts'], { on: '0' });
  await t.dispatcher.reportDocumentationDrift(t.event);
  assert.deepEqual(t.reads, []);
  assert.deepEqual(t.comments(), []);
});

test('documentation drift: admitting the review of a green commit reports the forgotten document once and adds no run', async () => {
  const t = await drift(['src/config.ts', 'src/runtime/a.ts', 'src/other.ts']);
  assert.equal((await t.dispatcher.enqueue(t.event)).status, 'queued');
  await t.dispatcher.enqueue(t.event);
  assert.equal(t.comments().length, 1);
  const [body] = t.comments();
  assert.match(body, new RegExp('commit ' + HEAD.slice(0, 8)));
  assert.match(body, /`README\.md` is not changed\. It describes: `src\/config\.ts`, `src\/runtime\/a\.ts`\n/);
  assert.match(body, /does not block the merge/);
  assert.doesNotMatch(body, /@|src\/other/);
  assert.deepEqual(
    t.jobs.list().map((job) => job.label),
    ['ci:success'],
    'only the review itself is a run',
  );
});

test('documentation drift: repeated, parallel and restarted looks at one commit write one comment', async () => {
  const t = await drift(['src/config.ts']);
  await Promise.all([t.dispatcher.reportDocumentationDrift(t.event), t.dispatcher.reportDocumentationDrift(t.event)]);
  await t.dispatcher.reportDocumentationDrift(t.event);
  assert.equal(t.comments().length, 1);
  const restarted = await drift(['src/config.ts']);
  await restarted.dispatcher.reportDocumentationDrift(restarted.event);
  assert.deepEqual(restarted.comments(), [], 'the ledger of the first process remembers the commit');
});

test('documentation drift: an unrelated change or an updated document gets no comment', async () => {
  for (const files of [['test/a.test.ts'], ['src/runtime-notes.md'], ['src/config.ts', 'README.md']]) {
    const t = await drift(files);
    await t.dispatcher.reportDocumentationDrift(t.event);
    assert.deepEqual(t.comments(), [], files.join());
  }
});

test('documentation drift: a source that was renamed away counts as changed', async () => {
  const moved = await drift([], { renamed: { filename: 'lib/config.ts', previous_filename: 'src/config.ts' } });
  await moved.dispatcher.reportDocumentationDrift(moved.event);
  assert.match(moved.comments()[0], /It describes: `src\/config\.ts`/);
});

test('documentation drift: a mapped document that does not exist at the commit is reported', async () => {
  const t = await drift(['src/config.ts', 'README.md'], { existing: [] });
  await t.dispatcher.reportDocumentationDrift(t.event);
  assert.match(t.comments()[0], /`README\.md` does not exist at this commit/);
});

test('documentation drift: a stale commit, a closed pull request or a push during the look gets no comment', async () => {
  for (const pull of [{ head: { ref: 'ai/issue-26', sha: 'd'.repeat(40) } }, { state: 'closed' }]) {
    const t = await drift(['src/config.ts'], { pull });
    await t.dispatcher.reportDocumentationDrift(t.event);
    assert.deepEqual(t.comments(), []);
  }
  const pushed = await drift(['src/config.ts']);
  const changedFiles = pushed.dispatcher.merger.changedFiles.bind(pushed.dispatcher.merger);
  pushed.dispatcher.merger.changedFiles = async (...args) => {
    pushed.live.head.sha = 'd'.repeat(40);
    return changedFiles(...args);
  };
  await pushed.dispatcher.reportDocumentationDrift(pushed.event);
  assert.deepEqual(pushed.comments(), []);
});

test('documentation drift: an invalid, unreadable or missing contract and a cut-off file list never fail the review', async () => {
  for (const contract of ['version: 9\n', new Error('HTTP 503'), null, 'version: 1\n']) {
    const t = await drift(['src/config.ts'], { contract });
    await t.dispatcher.reportDocumentationDrift(t.event);
    assert.deepEqual(t.comments(), []);
  }
  const long = await drift(['src/config.ts']);
  long.dispatcher.merger.changedFiles = async () => Array.from({ length: 1000 }, (_, n) => 'src/runtime/' + n);
  await long.dispatcher.reportDocumentationDrift(long.event);
  assert.deepEqual(long.comments(), []);
});

test('documentation drift: a comment that could not be written is tried again at the next look', async () => {
  const t = await drift(['src/config.ts']);
  const addComment = t.dispatcher.merger.forge.addComment;
  t.dispatcher.merger.forge.addComment = async () => {
    throw new Error('HTTP 500');
  };
  await t.dispatcher.reportDocumentationDrift(t.event);
  t.dispatcher.merger.forge.addComment = addComment;
  await t.dispatcher.reportDocumentationDrift(t.event);
  assert.equal(t.comments().length, 1);
});

test('documentation drift: file names cannot leave their code span, and long lists are cut', async () => {
  const files = ['src/runtime/`@marcel`', ...Array.from({ length: 7 }, (_, n) => 'src/runtime/f' + n)];
  const t = await drift(files);
  await t.dispatcher.reportDocumentationDrift(t.event);
  assert.match(t.comments()[0], /`src\/runtime\/_@marcel_`/);
  assert.match(t.comments()[0], /and 3 more/);
});

test('documentation drift: a document folder counts as changed through any file in it, and is no source of itself', () => {
  const mapping = [{ path: 'docs/adr', covers: ['docs', 'src/a.ts'] }];
  assert.deepEqual(mappedDocuments(mapping, ['docs/adr/one.md']), { touched: [], untouched: [] });
  assert.deepEqual(mappedDocuments(mapping, ['src/a.ts', 'docs/adr/one.md']).touched, [
    { path: 'docs/adr', sources: ['src/a.ts'] },
  ]);
  assert.deepEqual(mappedDocuments(mapping, ['src/a.ts']).untouched, [{ path: 'docs/adr', sources: ['src/a.ts'] }]);
});

// The same report, selected by the factory profile of the repository (#1620).
const ID = 'documentation-drift';
const registryOf = (overrides = {}) =>
  new CheckRegistry({ checks: [{ ...documentationCheck, ...overrides }], grantedCapabilities: ['forge-read'] });
const profiled = (checks = createCheckRegistry(), repository = 'owner/hello', version = 1) =>
  parseFactoryProfiles(
    {
      profiles: [{ id: 'standard', version: 1, checks: [{ id: ID, version }] }],
      factories: [{ repository, profile: 'standard' }],
    },
    checks,
  );
const logged = (t) => {
  const lines = [];
  t.dispatcher.logger = { ...t.dispatcher.logger, error: (...args) => lines.push(args.join(' ')) };
  return lines;
};

test('documentation check: a factory profile selects it without the switch, and the review job keeps its version and revision', async () => {
  const profiles = profiled();
  const t = await drift(['src/config.ts'], { on: '0', profiles });
  assert.equal((await t.dispatcher.enqueue(t.event)).status, 'queued');
  assert.equal(t.comments().length, 1);
  const [job] = JSON.parse(await readFile(t.jobs.file, 'utf8')).jobs;
  assert.deepEqual(job.checks, profiles.factories[0].checks);
  assert.equal(job.checks[0].version, 1);
  assert.match(job.checks[0].revision, /^[0-9a-f]{64}$/);
});

test('documentation check: a repository whose profile does not select it gets no report and no pin', async () => {
  for (const profiles of [undefined, profiled(undefined, 'owner/other')]) {
    const t = await drift(['src/config.ts'], { on: '0', profiles });
    await t.dispatcher.enqueue(t.event);
    assert.deepEqual(t.reads, []);
    assert.deepEqual(t.comments(), []);
    assert.equal(t.jobs.list().at(-1).checks, undefined);
  }
});

test('documentation check: the switch and the profile together write one comment', async () => {
  const t = await drift(['src/config.ts'], { profiles: profiled() });
  await t.dispatcher.enqueue(t.event);
  await t.dispatcher.reportDocumentationDrift(t.event);
  assert.equal(t.comments().length, 1);
});

// A review that waited for a run of its ticket, read back from the ledger by a new process whose registry is `checks`.
async function releasedAfterRestart(checks) {
  const profiles = profiled();
  const first = await drift(['src/config.ts'], { on: '0', profiles });
  const working = first.jobs.add({
    key: 'owner/hello#26:ai:ready',
    label: 'ai:ready',
    event: event('ai:ready', 26),
    status: 'running',
    created: 1,
  });
  assert.equal((await first.dispatcher.enqueue(first.event)).status, 'deferred');
  first.jobs.remove(working.id);
  await first.jobs.persist(2);
  const t = await drift(['src/config.ts'], { on: '0', profiles, checks });
  const lines = logged(t);
  const waiting = t.jobs.list().find((job) => job.waiting_for_run);
  assert.deepEqual(waiting.checks, profiles.factories[0].checks);
  assert.equal(await t.dispatcher.scheduler.releaseDeferred(waiting, ctx.clock), true);
  assert.equal(waiting.status, 'queued', 'the review goes on either way');
  return { ...t, lines };
}

test('documentation check: a review that waited across a restart runs the check it was admitted with', async () => {
  const t = await releasedAfterRestart(createCheckRegistry());
  assert.equal(t.comments().length, 1);
  assert.deepEqual(t.lines, []);
});

test('documentation check: after a restart with another version of the check the waiting review gets no report, and the log says why', async () => {
  const t = await releasedAfterRestart(registryOf({ version: 2 }));
  assert.deepEqual(t.comments(), []);
  assert.deepEqual(t.reads, []);
  assert.match(t.lines.join('\n'), /owner\/hello#34: .*documentation-drift changed since it was pinned/);
});

test('documentation check: a failure or the time limit is logged, writes nothing and does not stop the review', async () => {
  const cases = [
    [{ run: async () => Promise.reject(new Error('boom')) }, /boom/],
    [{ timeoutMs: 20, run: () => new Promise(() => {}) }, /timed out after 20 ms/],
  ];
  for (const [overrides, message] of cases) {
    const checks = registryOf(overrides);
    const t = await drift(['src/config.ts'], { on: '0', checks, profiles: profiled(checks) });
    const lines = logged(t);
    const before = t.jobs.list().length;
    await t.dispatcher.reportDocumentationDrift(t.event, t.dispatcher.config.factoryProfiles.factories[0].checks);
    assert.match(lines.join('\n'), message);
    assert.deepEqual(t.comments(), []);
    assert.equal((await t.dispatcher.enqueue(t.event)).status, 'queued');
    for (const job of t.jobs.list().slice(before)) t.jobs.remove(job.id);
    await t.jobs.persist(3);
  }
});

test('documentation check: it gets reads only, and stops reading once its time is up', async () => {
  let given;
  const spy = registryOf({
    run: async (input, signal, ports) => {
      given = ports;
      return documentationCheck.run(input, signal, ports);
    },
  });
  const t = await drift(['src/config.ts'], { checks: spy, profiles: profiled(spy) });
  await t.dispatcher.reportDocumentationDrift(t.event);
  assert.deepEqual(Object.keys(given), ['forge-read']);
  assert.deepEqual(Object.keys(given['forge-read']).sort(), ['changedFiles', 'getPull', 'readFile']);

  const controller = new AbortController();
  const reads = [];
  const ports = {
    'forge-read': {
      getPull: async () => structuredClone(t.live),
      readFile: async (_repository, path) => {
        reads.push(path);
        return { sha: 'c'.repeat(40), content: Buffer.from(MAPPING).toString('base64') };
      },
      changedFiles: async () => {
        controller.abort();
        return ['src/config.ts'];
      },
    },
  };
  const input = { repository: 'owner/hello', number: 34, head: HEAD };
  await assert.rejects(documentationCheck.run(input, controller.signal, ports), { name: 'AbortError' });
  assert.deepEqual(reads, [CONTRACT]);
  await assert.rejects(documentationCheck.run({ number: 34 }, controller.signal, ports), /needs a repository/);
  await assert.rejects(documentationCheck.run(input, controller.signal, {}), /needs to read the forge/);
});

test('documentation check: a version the registry does not have stops the start', () => {
  assert.throws(() => profiled(undefined, undefined, 2), /version 2 is not registered \(registered: 1\)/);
});
