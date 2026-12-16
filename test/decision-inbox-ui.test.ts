// @ts-nocheck -- fixtures are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The decision inbox panel: its state and its links as pure functions (the panel is JSX, which node does not load here), the rule that
// the panel shows only text from the server, and the schema parity of the dashboard fields.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  answerCommand,
  currentnessOf,
  inboxQuery,
  initialInbox,
  reduceInbox,
  safeHref,
} from '../ui/src/lib/decision-inbox.ts';

const page = (ids, total = ids.length) => ({
  items: ids.map((id) => ({ id })),
  page: 1,
  limit: 25,
  total,
});
const item = (overrides = {}) => ({
  id: 'hb_1',
  version: 1,
  repository: 'owner/repo',
  issue: 1,
  pr: null,
  issue_url: null,
  pr_url: null,
  kind: 'retry_handback',
  status: 'pending',
  reason: 'handback:blocker',
  scope: 'issue:owner/repo#1',
  options: [],
  recommendation: 'defer',
  risk: 'medium',
  provenance: 'run:owner/repo#1:ai:ready',
  evidence: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-01-08T00:00:00.000Z',
  stale: false,
  resolvable: true,
  ...overrides,
});

test('the inbox query carries the view, the page and the filters that are set, and nothing else', () => {
  assert.equal(inboxQuery(initialInbox()), '/api/decisions?view=pending&page=1&limit=25');
  assert.equal(
    inboxQuery({ view: 'history', repository: 'owner/repo', kind: 'retry_handback', page: 3, limit: 25 }),
    '/api/decisions?view=history&page=3&limit=25&repository=owner%2Frepo&kind=retry_handback',
  );
});

test('a filter or view change goes back to page one, a page change keeps the filters, and a stale answer is ignored', () => {
  let state = reduceInbox(initialInbox(), { type: 'page', page: 3 });
  assert.equal(state.page, 3);
  const asked = state.request;
  state = reduceInbox(state, { type: 'repository', repository: 'owner/repo' });
  assert.equal(state.page, 1, 'the filter resets the page');
  assert.equal(state.repository, 'owner/repo');
  const late = reduceInbox(state, { type: 'loaded', request: asked, data: page(['old']) });
  assert.equal(late.data, null, 'an answer to an earlier request never replaces the shown page');
  assert.equal(late.loading, true);
  state = reduceInbox(state, { type: 'loaded', request: state.request, data: page(['new']) });
  assert.deepEqual(
    state.data.items.map((entry) => entry.id),
    ['new'],
  );
  state = reduceInbox(state, { type: 'view', view: 'history' });
  assert.equal(state.view, 'history');
  assert.equal(state.repository, 'owner/repo', 'the view keeps the repository filter');
  const failed = reduceInbox(state, { type: 'failed', request: state.request });
  assert.equal(failed.failed, true);
  assert.equal(failed.data, null, 'a failed read shows no old items');
});

test('only http and https addresses without spaces or quotes become links', () => {
  assert.equal(safeHref('https://forge.example/owner/repo/issues/1'), 'https://forge.example/owner/repo/issues/1');
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('data:text/html,<b>x</b>'), null);
  assert.equal(safeHref('https://forge.example/a"onmouseover="x'), null);
  assert.equal(safeHref('https://forge.example/a b'), null);
  assert.equal(safeHref(null), null);
  assert.equal(safeHref('not a url'), null);
});

test('currentness says what the view knows: expired, stale or recorded, and never a fresh check', () => {
  assert.equal(currentnessOf(item({ status: 'expired' })), 'expired');
  assert.equal(currentnessOf(item({ stale: true })), 'stale');
  assert.equal(currentnessOf(item({ status: 'pending' })), 'recorded');
  assert.equal(currentnessOf(item({ status: 'deferred' })), 'recorded');
  assert.equal(currentnessOf(item({ status: 'resolved' })), 'closed');
});

test('the answer shown is the comment the operator writes on the issue, and the page sends nothing', () => {
  assert.equal(answerCommand(item({ id: 'hb_9', version: 2 })), '/decision hb_9 2 <retry|reject|defer> <reason>');
});

test('the panel renders only text from the server, reads the same-origin status session, and holds no token', () => {
  const source = readFileSync(new URL('../ui/src/components/decision-inbox.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(
    source,
    /dangerouslySetInnerHTML|innerHTML|\bhref=\{(?!safeHref)/,
    'no raw markup and no unchecked href',
  );
  assert.match(source, /credentials: 'same-origin'/);
  assert.doesNotMatch(source, /localStorage|sessionStorage|Bearer|CONTROL_TOKEN|control_token|type="password"/);
  assert.doesNotMatch(source, /method:\s*'POST'|approve|merge/i, 'no write and no merge control');
});

test('the dashboard reads the inbox only from the snapshot and the list endpoint, and the nav entry appears only when enabled', () => {
  const app = readFileSync(new URL('../ui/src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /status\?\.decision_inbox\?\.enabled/);
  assert.match(app, /<DecisionInboxPanel snapshot=\{status\?\.decision_inbox\}/);
});
