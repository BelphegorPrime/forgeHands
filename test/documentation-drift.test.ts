// @ts-nocheck -- the fixtures are deliberately loose, like direct-security-review
// DOCUMENTATION_DRIFT_REPORT (#1617): a green pull request that changes mapped files but not their document gets one comment, and nothing else.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mappedDocuments } from '#src/agent/documentation-drift.js';
import { loadConfig } from '#src/config.js';
import { API, buildSensitive, ciEvent, env, withMerge } from './helpers/direct.ts';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const CONTRACT = '.forgehands/contract.yaml';
const MAPPING = 'version: 1\ndocumentation:\n  - path: README.md\n    covers: [src/config.ts, src/runtime]\n';

async function drift(files, { on = '1', contract = MAPPING, existing = ['README.md'], pull = {}, renamed } = {}) {
  const built = await buildSensitive(files, { extra: { DOCUMENTATION_DRIFT_REPORT: on } });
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
