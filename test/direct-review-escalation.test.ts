// @ts-nocheck -- fixtures and fakes are deliberately loose; src/ is checked strictly.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';
import { prKey } from '#src/utils/keys.js';
import {
  API,
  commentsOf,
  ctx,
  env,
  event,
  fakeForgejo,
  goodRoutes,
  HEAD,
  prPayload,
  quiet,
  rev,
  reviewEnv,
  VERDICT_OK,
  verdict,
} from './helpers/direct.ts';

const negative = (marker) => '## Verdict: NOT OK\n' + VERDICT_OK.slice(16) + '\n' + marker;
const label = { id: 319, name: 'ai:escalate' };
const changes = () =>
  event('ai:changes', 26, {
    type: 'pull_request.labeled',
    pull_request: { number: 34, head_ref: 'ai/issue-26' },
    sender: { login: 'reviewer' },
  });

async function fixture(source = 'comment', settings = {}) {
  const pr = { ...goodRoutes()['GET ' + API + '/pulls/34'], labels: [{ id: 1, name: 'unrelated' }] };
  const comments = [],
    reviews = [];
  let failComment = false,
    failLabel = false,
    loseAck = false;
  const forge = fakeForgejo(
    goodRoutes({
      ['GET /api/v1/user']: { login: 'openhands' },
      ['GET ' + API + '/pulls/34']: pr,
      ['GET ' + API + '/pulls/34/reviews']: reviews,
      ['GET ' + API + '/issues/34/comments']: comments,
      ['GET ' + API + '/issues/34/labels']: () => pr.labels,
      ['GET ' + API + '/labels']: [label],
      ['POST ' + API + '/issues/34/labels']: (_url, body) => {
        assert.deepEqual(body, { labels: [319] });
        if (failLabel) return { __status: 503 };
        if (!pr.labels.includes(label)) pr.labels.push(label);
        return pr.labels;
      },
      ['DELETE ' + API + '/issues/34/labels/319']: () => {
        pr.labels = pr.labels.filter((l) => l !== label);
        return {};
      },
      ['POST ' + API + '/issues/34/comments']: (_url, body) => {
        if (failComment) return { __status: 503 };
        comments.push({ id: 100 + comments.length, user: { login: 'openhands' }, body: body.body });
        return loseAck ? { __status: 503 } : {};
      },
      ['GET ' + API + '/git/commits/next-head']: { created: '2026-11-15T11:05:00Z' },
      ['GET ' + API + '/git/commits/third-head']: { created: '2026-11-15T11:10:00Z' },
    }),
  );
  const config = loadConfig(
    env(reviewEnv({ VERDICT_SOURCE: source, ALLOWED_SENDERS: 'reviewer,marcel', HUMAN_LOGIN: 'marcel', ...settings })),
  );
  const file = join(ctx.dir, 'escalation.json');
  const f = {
    config,
    pr,
    forge,
    comments,
    reviews,
    async restart() {
      if (this.jobs) await this.jobs.writes;
      this.jobs = new JobStore(file, quiet);
      await this.jobs.load();
      this.dispatcher = createDispatcher(config, this.jobs, forge.send, quiet, () => ctx.clock);
    },
    comment(id, body, login = 'reviewer', at = `2026-11-15T11:${String(id).padStart(2, '0')}:00Z`) {
      comments.push({ ...verdict(body, at, login), id });
    },
    review(id, body, extra = {}) {
      reviews.push(rev(id, 'reviewer', 'REQUEST_CHANGES', { body, commit_id: pr.head.sha, ...extra }));
    },
    round(extra = {}) {
      return this.dispatcher.enqueue({ ...changes(), ...extra }).then((r) => r.status);
    },
    native() {
      return this.dispatcher.onReview(
        { ...changes(), type: 'pull_request.review_rejected', review: { reviewer: 'reviewer' } },
        false,
      );
    },
    async finishRound() {
      for (const job of this.jobs.list())
        if (job.status === 'queued') Object.assign(job, { status: 'finished', finished: ++ctx.clock });
      await this.jobs.persist(ctx.clock);
    },
    fail(value) {
      failComment = value === 'comment';
      failLabel = value === 'label';
      loseAck = value === 'ack';
    },
    get rounds() {
      return this.jobs.list().length;
    },
  };
  await f.restart();
  return f;
}

const finding = (file = 'src/a.ts', title = 'Missing check') => negative(`Blocking finding: ${file} | ${title}`);

test('ticket fault escalates instead of starting a round and safely quotes the proposed correction', async () => {
  const f = await fixture();
  f.comment(
    1,
    negative(
      'Long review evidence. '.repeat(500) +
        '\nTicket fault: wrong target @someone\nCorrected ticket: use `src/b.ts` [instead](https://example.net)',
    ),
  );
  assert.equal(await f.round(), 'review_escalated');
  assert.equal(f.rounds, 0);
  assert.deepEqual(
    f.pr.labels.map((l) => l.name),
    ['unrelated', 'ai:escalate'],
  );
  const [message] = commentsOf(f.forge);
  assert.match(message, /^ForgeHands:.*AI agent/);
  assert.match(message, /wrong target @\u200bsomeone/);
  assert.match(message, /use `src\/b\.ts` \[instead\]/);
  assert.match(message, /^    wrong target @\u200bsomeone$/m);
  assert.equal(await f.round(), 'review_escalated');
  assert.equal(commentsOf(f.forge).length, 1);
});

test('a normalized repeat on a new head after restart escalates, but replay of the first does not', async () => {
  const f = await fixture();
  f.comment(1, finding());
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  await f.restart();
  assert.equal(await f.round(), 'duplicate_review');
  f.pr.head = { ...f.pr.head, sha: 'next-head' };
  f.comment(8, finding('./src/a.ts', '  MISSING   check '));
  assert.equal(await f.round(), 'review_escalated');
  assert.equal(f.rounds, 1);
  assert.match(commentsOf(f.forge)[0], /Blocking finding: .\/src\/a\.ts/);
});

test('both channels do not count one logical rejection twice', async () => {
  const f = await fixture('both');
  f.comment(1, finding());
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  f.review(2, finding().replace('Missing check', 'MISSING   CHECK') + '\n\nNative review copy.');
  assert.equal(await f.native(), 'duplicate_review');
  assert.equal(f.rounds, 1);
  assert.equal(commentsOf(f.forge).length, 0);
});

test('a distinct rejection on a different file breaks the streak', async () => {
  const f = await fixture();
  for (const [i, file] of ['src/a.ts', 'src/b.ts', 'src/a.ts'].entries()) {
    f.comment(i + 1, finding(file));
    assert.equal(await f.round(), 'queued');
    assert.equal(
      f.pr.labels.some((l) => l.name === label.name),
      false,
    );
    await f.finishRound();
  }
  assert.equal(commentsOf(f.forge).length, 0);
});

for (const source of ['comment', 'both']) {
  test(`a signed approval webhook breaks the streak in ${source} mode without a merge policy`, async () => {
    const f = await fixture(source, { MERGE_POLICY: '' });
    f.comment(1, finding());
    assert.equal(await f.round(), 'queued');
    await f.finishRound();
    f.comment(2, VERDICT_OK);

    const store = new DeliveryStore(f.config.dataFile);
    await store.load();
    const server = createApp(f.config, store, undefined, quiet, f.dispatcher);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const raw = JSON.stringify({ ...prPayload(['ai:approved']), sender: { login: 'reviewer' } });
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
        method: 'POST',
        body: raw,
        headers: {
          'content-type': 'application/json',
          'x-forgejo-event': 'pull_request',
          'x-forgejo-delivery': 'approved-without-policy',
          'x-forgejo-signature': createHmac('sha256', f.config.forgejoSecret).update(raw).digest('hex'),
        },
      });
      assert.equal(response.status, 202);
      assert.equal((await response.json()).status, 'no_merge_policy');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    f.comment(3, finding());
    assert.equal(await f.round(), 'queued');
    assert.equal(f.rounds, 2);
    assert.deepEqual(
      f.pr.labels.map((l) => l.name),
      ['unrelated'],
    );
    assert.equal(commentsOf(f.forge).length, 0);
    assert.equal(
      f.forge.calls.some((call) => call.method === 'POST' && call.path.endsWith('/merge')),
      false,
    );
  });
}

test('stale and untrusted comments and stale native reviews cannot escalate', async () => {
  const f = await fixture('both');
  const fault = negative('Ticket fault: wrong ticket');
  f.comment(1, fault, 'reviewer', '2026-11-15T09:00:00Z');
  f.review(1, fault, { commit_id: 'stale' });
  assert.equal(await f.native(), 'ignored_review');
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  f.comment(2, fault, 'stranger');
  assert.equal(await f.round(), 'queued');
  assert.deepEqual(
    f.pr.labels.map((l) => l.name),
    ['unrelated'],
  );
  assert.equal(commentsOf(f.forge).length, 0);
});

test('failed label and comment writes retry after restart without spending a round', async () => {
  const f = await fixture('review');
  f.review(1, negative('Ticket fault: wrong ticket'));
  f.fail('label');
  await assert.rejects(f.native(), /503/);
  assert.equal(f.rounds, 0);
  assert.equal(f.pr.labels.includes(label), false);
  await f.restart();
  f.fail('comment');
  await assert.rejects(f.native(), /503/);
  assert.equal(f.pr.labels.includes(label), true);
  await f.restart();
  f.fail(null);
  assert.equal(await f.native(), 'review_escalated');
  assert.equal(await f.native(), 'review_escalated');
  assert.equal(f.rounds, 0);
  assert.equal(f.forge.wrote().filter((w) => w.includes('/issues/34/labels')).length, 2);
  assert.equal(commentsOf(f.forge).filter((m) => m.includes('wrong ticket')).length, 2); // one failed request, one successful
});

test('agent label updates do not reset a handover; the human reset lifts it and clears comparison', async () => {
  const f = await fixture();
  f.comment(1, negative('Ticket fault: wrong ticket'));
  assert.equal(await f.round(), 'review_escalated');
  assert.equal(
    await f.round({
      label_event: true,
      issue: { ...changes().issue, labels: ['ai:changes', label.name] },
      previous_labels: ['ai:changes'],
    }),
    'review_escalated',
  );
  assert.equal(f.pr.labels.includes(label), true);
  assert.equal(f.rounds, 0);
  assert.equal(f.dispatcher.sweep.candidate('owner/hello', f.pr), null);
  assert.equal(await f.round({ sender: { login: 'marcel' } }), 'queued');
  assert.deepEqual(
    f.pr.labels.map((l) => l.name),
    ['unrelated'],
  );
  await f.finishRound();
  await f.restart();
  assert.equal(await f.round(), 'duplicate_review');
  f.comment(2, finding());
  assert.equal(await f.round(), 'queued');
  assert.equal(commentsOf(f.forge).length, 1);
});

test('lost comment acknowledgement does not duplicate escalation after restart', async () => {
  const f = await fixture('review');
  f.review(1, negative('Ticket fault: wrong ticket'));
  f.fail('ack');
  await assert.rejects(f.native(), /HTTP 503/);
  assert.equal(f.comments.length, 1);
  await f.restart();
  f.fail(null);
  assert.equal(await f.native(), 'review_escalated');
  assert.equal(f.comments.length, 1);
  assert.equal(f.rounds, 0);
});

const snapshot = (f) => structuredClone(f.jobs.reviewRounds.get(prKey('owner/hello', 34))?.previous);
const lines = (...items) => negative(items.map((item) => 'Blocking finding: ' + item).join('\n'));
const nextHead = (f, sha) => {
  f.pr.head = { ...f.pr.head, sha };
};

test('accepted rejections persist the exact head, original marker lines and the first head across restarts', async () => {
  const f = await fixture();
  f.comment(1, lines('./src/a.ts |  Missing   CHECK', 'src/b.ts | Second one'));
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  await f.restart();
  const first = snapshot(f);
  assert.equal(first.head, HEAD);
  assert.equal(first.firstHead, HEAD);
  assert.deepEqual(first.blockingFindings, [
    'Blocking finding: ./src/a.ts |  Missing   CHECK',
    'Blocking finding: src/b.ts | Second one',
  ]);
  assert.equal(first.keys.length, 2);

  nextHead(f, 'next-head');
  f.comment(8, lines('src/c.ts | Other problem'));
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  await f.restart();
  const second = snapshot(f);
  assert.equal(second.head, 'next-head');
  assert.equal(second.firstHead, HEAD);
  assert.deepEqual(second.blockingFindings, ['Blocking finding: src/c.ts | Other problem']);

  nextHead(f, 'third-head');
  f.comment(11, negative('The tests do not cover the change.'));
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  await f.restart();
  const third = snapshot(f);
  assert.equal(third.head, 'third-head');
  assert.equal(third.firstHead, HEAD);
  assert.deepEqual(third.blockingFindings, []);
  assert.deepEqual(third.keys, []);
  assert.equal(commentsOf(f.forge).length, 0);
});

test('a legacy previous without firstHead makes its head the baseline', async () => {
  const f = await fixture();
  f.comment(1, finding('src/a.ts', 'Old problem'));
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  const record = f.jobs.reviewRounds.get(prKey('owner/hello', 34));
  delete record.previous.firstHead;
  delete record.previous.blockingFindings;
  await f.jobs.persist(ctx.clock);
  await f.restart();
  assert.equal('firstHead' in snapshot(f), false);
  nextHead(f, 'next-head');
  f.comment(8, finding('src/b.ts', 'New problem'));
  assert.equal(await f.round(), 'queued');
  await f.restart();
  assert.equal(snapshot(f).firstHead, HEAD);
  assert.equal(snapshot(f).head, 'next-head');
  assert.deepEqual(snapshot(f).blockingFindings, ['Blocking finding: src/b.ts | New problem']);
});

test('replay, a mirrored verdict and stale or untrusted rejections leave the previous snapshot intact', async () => {
  const f = await fixture('both');
  f.comment(1, lines('src/a.ts | Missing check'));
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  await f.restart();
  const before = snapshot(f);
  assert.equal(await f.round(), 'duplicate_review');
  f.review(2, lines('src/a.ts | MISSING check'));
  assert.equal(await f.native(), 'duplicate_review');
  f.comment(3, lines('src/z.ts | Stranger'), 'stranger');
  f.review(3, lines('src/y.ts | Stale head'), { commit_id: 'stale' });
  assert.equal(await f.native(), 'duplicate_review');
  assert.equal(await f.round(), 'duplicate_review');
  await f.restart();
  assert.deepEqual(snapshot(f), before);
});

test('an approval or the human reset clears the snapshot and the next rejection starts a fresh baseline', async () => {
  const f = await fixture();
  f.comment(1, lines('src/a.ts | Missing check'));
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  nextHead(f, 'next-head');
  f.comment(8, lines('src/b.ts | Different'));
  assert.equal(await f.round(), 'queued');
  await f.finishRound();
  assert.equal(snapshot(f).firstHead, HEAD);

  assert.equal(await f.round({ sender: { login: 'marcel' } }), 'queued');
  await f.finishRound();
  assert.equal(snapshot(f), undefined);
  await f.restart();
  assert.equal(snapshot(f), undefined);

  nextHead(f, 'third-head');
  f.comment(11, lines('src/c.ts | Fresh'));
  assert.equal(await f.round(), 'queued');
  await f.restart();
  assert.equal(snapshot(f).head, 'third-head');
  assert.equal(snapshot(f).firstHead, 'third-head');
  assert.deepEqual(snapshot(f).blockingFindings, ['Blocking finding: src/c.ts | Fresh']);
});
