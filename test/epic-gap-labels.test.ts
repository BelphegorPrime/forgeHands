import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, beforeEach, afterEach } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { epicKey } from '../src/agent/epic-gaps.ts';
import { loadConfig } from '../src/config.ts';
import { JobStore } from '../src/store/jobs.ts';
import { API, env, event, fakeForgejo, issue, quiet } from './helpers/direct.ts';

const clock = 1_000_000;
const repo = 'owner/hello';
const number = 26;
const key = epicKey(repo, number);
const url = 'https://forge.example/owner/hello/issues/26#issuecomment-7';
const quote = 'Not met:\n- The export is missing.';
const setting = '  Prio:Urgent, , prio:HIGH, prio:urgent  ';
const suffix = '(EPIC_GAP_LABELS: only epics labelled prio:urgent, prio:high are replanned)';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fh-epic-labels-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function run({
  snapshot,
  eventLabels = [],
  allowed,
  budget = '2',
  planner = true,
  prior = false,
}: {
  snapshot?: string[];
  eventLabels?: string[];
  allowed?: string;
  budget?: string;
  planner?: boolean;
  prior?: boolean;
}) {
  const planned = { id: 8, name: 'ai:plan' };
  const path = API + '/issues/' + number;
  const forge = fakeForgejo({
    ['GET /api/v1/user']: { login: 'Reviewer' },
    ['GET ' + path]: issue(number, 'open'),
    ['GET ' + path + '/comments']: [
      {
        id: 7,
        user: { login: 'reviewer' },
        body: 'Met: Existing behavior.\n' + quote,
        created_at: new Date(clock).toISOString(),
        html_url: url,
      },
    ],
    ['GET ' + path + '/labels']: planner ? [planned] : [],
    ['GET ' + API + '/labels']: [planned],
    ['POST ' + path + '/comments']: {},
    ['DELETE ' + path + '/labels/8']: {},
    ['POST ' + path + '/labels']: {},
  });
  const config = loadConfig(
    env({
      EPIC_GAP_LABELS: allowed,
      EPIC_GAP_REPLAN: budget,
      ...(planner ? {} : { SPLIT_LABEL: 'missing', EPIC_LABELS: 'missing' }),
    }),
  );
  assert.equal(config.mode, 'direct');
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  if (snapshot !== undefined) jobs.setLabels(key, snapshot, clock);
  if (prior) {
    jobs.epicGaps.set(key, {
      repository: repo,
      issue: number,
      sha: 'previous-head',
      at: clock - 1,
      replans: 1,
      human: false,
      reason: 'older review',
      not_met: ['previous gap one', 'previous gap two'],
      reviews: [],
    });
  }
  const dispatcher = new Dispatcher(config, jobs, forge.send as unknown as typeof fetch, quiet, () => clock);
  const handed: { text: string; reason: string }[] = [];
  dispatcher.epicGaps.hooks.hand = async (_event, text, reason) => {
    handed.push({ text, reason });
  };
  const review = event('epic:done', number);
  const job = jobs.add({
    key: key + ':epic:done',
    label: 'epic:done',
    event: {
      ...review,
      source: 'forgejo',
      repository: { ...review.repository, html_url: null },
      issue: { ...review.issue, labels: eventLabels, comments: 1 },
      epic: { children: [], head_sha: 'aaaa1111bbbb2222' },
    },
    status: 'done',
    created: clock - 20,
    started: clock - 10,
  });
  const result = await dispatcher.epicGaps.review(job);
  return { result, forge, handed, record: jobs.epicGaps.get(key) };
}

const cases = [
  {
    title: 'a mixed-case snapshot matches one of multiple allowed names',
    snapshot: ['PRIO:HiGh'],
    allowed: setting,
    replan: true,
  },
  {
    title: 'a nonmatching snapshot leaves the replan counter unchanged',
    snapshot: ['prio:low'],
    allowed: setting,
    prior: true,
    replan: false,
  },
  { title: 'an unlabelled epic is filtered', snapshot: [], allowed: setting, replan: false },
  { title: 'an unset allowlist preserves replanning', snapshot: [], replan: true },
  { title: 'an explicitly empty allowlist preserves replanning', snapshot: ['prio:low'], allowed: '', replan: true },
  { title: 'a missing snapshot uses the event labels', eventLabels: ['PRIO:Urgent'], allowed: setting, replan: true },
  {
    title: 'an empty snapshot overrides a stale matching event',
    snapshot: [],
    eventLabels: ['prio:urgent'],
    allowed: setting,
    replan: false,
  },
] as const;

for (const { title, replan, ...options } of cases) {
  test(title, async () => {
    const t = await run({
      ...options,
      snapshot: 'snapshot' in options ? [...options.snapshot] : undefined,
      eventLabels: 'eventLabels' in options ? [...options.eventLabels] : undefined,
    });
    if (replan) {
      assert.equal(t.result, 'replanned');
      assert.equal(t.record?.replans, 1);
      assert.equal(t.record?.human, false);
      assert.deepEqual(t.handed, []);
      assert.deepEqual(t.forge.wrote(), [
        'POST /issues/26/comments',
        'DELETE /issues/26/labels/8',
        'POST /issues/26/labels',
      ]);
      assert.deepEqual(t.forge.calls.find((call) => call.method === 'POST' && call.path.endsWith('/labels'))?.body, {
        labels: [8],
      });
    } else {
      assert.equal(t.result, 'handed');
      assert.equal(t.record?.replans, 'prior' in options ? 1 : 0);
      assert.equal(t.record?.human, true);
      assert.deepEqual(t.record?.reviews, [url]);
      assert.deepEqual(t.forge.wrote(), []);
      assert.equal(t.handed.length, 1);
      assert.equal(t.handed[0].reason, 'epic_gaps');
      assert.ok(t.handed[0].text.includes(suffix));
      assert.ok(t.handed[0].text.includes(quote));
      assert.ok(t.handed[0].text.includes(url));
      assert.equal(t.forge.calls.filter((call) => call.method === 'GET' && call.path.endsWith('/labels')).length, 1);
    }
  });
}

for (const item of [
  { title: 'disabled budget keeps its existing reason', options: { budget: '0' }, why: 'EPIC_GAP_REPLAN is off' },
  { title: 'missing planner keeps its existing reason', options: { planner: false }, why: 'No planner label is there' },
]) {
  test(item.title, async () => {
    const t = await run({ ...item.options, snapshot: ['prio:low'], allowed: setting });
    assert.equal(t.result, 'handed');
    assert.equal(t.record?.replans, 0);
    assert.deepEqual(t.forge.wrote(), []);
    assert.equal(t.handed.length, 1);
    assert.ok(t.handed[0].text.includes(item.why));
    assert.ok(!t.handed[0].text.includes('EPIC_GAP_LABELS'));
  });
}

test('configuration keeps EPIC_GAP_LABELS empty when unset, blank, or only separators', () => {
  for (const value of [undefined, '', ' ', ', , ']) {
    const config = loadConfig(env({ EPIC_GAP_LABELS: value }));
    assert.equal(config.mode, 'direct');
    assert.deepEqual(config.epicGapLabels, []);
    assert.equal(config.epicGapReplan, 2);
  }
});

test('configuration normalizes labels, deduplicates in order, and preserves internal spaces', () => {
  const config = loadConfig(
    env({ EPIC_GAP_LABELS: ' Prio:Urgent, In Review,, prio:urgent, PRIO:HIGH ', EPIC_GAP_REPLAN: '3' }),
  );
  assert.equal(config.mode, 'direct');
  assert.deepEqual(config.epicGapLabels, ['prio:urgent', 'in review', 'prio:high']);
  assert.equal(config.epicGapReplan, 3);
});
