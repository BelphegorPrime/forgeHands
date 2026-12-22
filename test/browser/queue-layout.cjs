const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { extname, resolve } = require('node:path');
const { chromium } = require('playwright');

const repositories = ['sample/alpha', 'sample/beta'];
const initialGenerated = '2026-01-01T12:00:00Z';
const updatedGenerated = '2026-01-01T12:05:00Z';
const totals = {
  merged: 0, merged_without_human: 0, blocked: 0, split: 0,
  merge_seconds: { median: null, p90: null }, rounds_per_merged: null,
  rounds_without_commit: 0, review_retries: 0, error_retries: 0, infra_failures: 0,
  infra_by_kind: {}, cost: 0, tokens: null,
  revert_rate: { merges: 0, reverted: 0, needed_human: 0, ratio: null },
};
const summary = { last_7_days: totals, last_30_days: totals, tiers: {} };
const dashboardFor = (generated) => ({
  generated,
  limits: { running: 1, max_concurrent: 3, max_rounds: 4, max_runs_per_hour: 10 },
  clone_breaker: { state: 'closed', since: null, retry_at: null, trial_until: null },
  notify: { channels: [], immediate: [], digest: null },
  dry_run: null,
  summary: Object.fromEntries(repositories.map((repo) => [repo, summary])),
  issues: [],
  expensive: [],
  most_expensive_open_issues: [],
  risk_assessments: [],
  waiting_for_human: [],
  factory: {
    since: generated,
    stalled_tickets: { count: 0, actions: {}, list: [] },
    stuck_pull_requests: { count: 0, blocks: {}, list: [] },
    merge_decisions: { open: [], counts: { merged: 0, not_merged: {} } },
    handbacks: {},
    preflight: { results: {}, rules: [], notes: [] },
    epic_gaps: { count: 0, actions: {}, list: [] },
    epic_reviews: { count: 0, list: [] },
    deleted_in_forge: 0,
    operator_tickets: { count: 0, list: [] },
    revert_rate: { alert_percent: null },
  },
});
const longTitle = 'Review deployment readiness and validate all repository configuration before releasing ' + 'x'.repeat(90);
const waitingReason = 'Waiting for an upstream dependency to finish before available worker capacity can be assigned.';
const refreshedReason = 'Waiting for the refreshed upstream dependency to finish before a worker is assigned.';
const entry = (issue, title, reason = null, priority = 0) => ({
  issue, title, reason, url: null, kind: 'issue', priority, priority_source: null, root: issue, queued_since: initialGenerated,
});
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
const priorityPath = '/api/control/priority';
const token = 'queue-layout-dummy';
const priorityLabels = { raise: 'priority:high', lower: 'priority:low', reset: null };
let mutations = 0;
let generated = initialGenerated;
let betaWaitingReason = waitingReason;
let betaStartablePriority = 0;
const priorityRequests = [];
const queueFetches = [];

function jsonResponse(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
}

async function readJson(req, limit = 8192) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function respond(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (data, status = 200) => jsonResponse(res, data, status);
  if (req.method === 'POST' && url.pathname === priorityPath) {
    mutations++;
    if (req.headers.authorization !== `Bearer ${token}`) return json({ error: 'unauthorized' }, 401);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return json({ error: 'expected_json' }, 400);
    let body;
    try {
      body = await readJson(req);
    } catch {
      return json({ error: 'invalid_priority_request' }, 400);
    }
    priorityRequests.push({ authorization: req.headers.authorization, contentType: req.headers['content-type'], body });
    const { repository, issue, action, reason } = body ?? {};
    if (
      !repositories.includes(repository) ||
      !Number.isSafeInteger(issue) || issue <= 0 ||
      !['raise', 'lower', 'reset'].includes(action) ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 500
    )
      return json({ error: 'invalid_priority_request' }, 400);
    betaStartablePriority = action === 'raise' ? 1 : action === 'lower' ? -1 : 0;
    return json({ result: 'applied', label: priorityLabels[action] });
  }
  if (req.method !== 'GET') {
    mutations++;
    return json({}, 405);
  }
  if (url.pathname === '/api/dashboard') return json(dashboardFor(generated));
  if (url.pathname === priorityPath) {
    return req.headers.authorization === `Bearer ${token}`
      ? json({ raise: true, lower: true, reset: true })
      : json({ error: 'unauthorized' }, 401);
  }
  if (url.pathname === '/api/queue') {
    const repository = url.searchParams.get('repository');
    if (!repositories.includes(repository)) return json({}, 404);
    queueFetches.push(repository);
    const beta = repository === repositories[1];
    return json({
      repository,
      running: beta ? [entry(21, 'Beta worker running')] : [],
      startable: beta ? [entry(22, longTitle, null, betaStartablePriority)] : [],
      waiting: beta ? [entry(23, 'Beta dependency pending', betaWaitingReason)] : [],
    });
  }
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!/^\/(?:index\.html|assets\/[\w.-]+)$/.test(path)) return res.writeHead(404).end();
  const asset = await readFile(resolve('dist/dashboard', '.' + path));
  res.writeHead(200, { 'Content-Type': mime[extname(path)] ?? 'application/octet-stream' }).end(asset);
}

async function fits(locator, width, description) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1, `${description} exceeds ${width}px: ${JSON.stringify(box)}`);
}

async function until(condition, description, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function check(browser, base, width) {
  generated = initialGenerated;
  betaWaitingReason = waitingReason;
  betaStartablePriority = 0;
  mutations = 0;
  priorityRequests.length = 0;
  queueFetches.length = 0;
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.setDefaultTimeout(5000);
  let socket = null;
  await page.routeWebSocket(/\/dashboard\/ws$/, (ws) => {
    socket = ws;
    ws.onClose(() => {
      if (socket === ws) socket = null;
    });
  });
  try {
    await page.goto(base);
    await page.getByRole('link', { name: 'Queue', exact: true }).click();
    const queue = page.getByRole('region', { name: 'Repository queue' });
    const selector = queue.getByRole('combobox', { name: 'Queue repository' });
    await selector.selectOption(repositories[1]);
    const selection = () => new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('repository');
    assert.equal(selection(), repositories[1]);
    socket = null;
    await page.reload();
    await queue.getByText('Beta worker running', { exact: false }).waitFor();
    assert.equal(selection(), repositories[1]);
    assert.equal(await selector.inputValue(), repositories[1]);
    for (const [group, content] of [['Running', 'Beta worker running'], ['Startable', longTitle], ['Waiting', waitingReason]]) {
      const card = queue.getByText(`${group} (1)`, { exact: true }).locator('../..');
      await card.getByText(content, { exact: false }).waitFor();
    }
    await until(() => socket !== null, 'dashboard WebSocket connection');
    betaWaitingReason = refreshedReason;
    generated = updatedGenerated;
    await page.evaluate(() => {
      window.__queueNoReload = true;
    });
    socket.send(JSON.stringify(dashboardFor(generated)));
    await queue.getByText(refreshedReason, { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => window.__queueNoReload === true), true, 'queue refresh must not reload the page');
    assert.equal(await queue.getByText(waitingReason, { exact: false }).count(), 0, 'stale waiting reason must be replaced');
    assert.equal(selection(), repositories[1]);
    assert.equal(await selector.inputValue(), repositories[1]);
    const row = queue.getByRole('listitem').filter({ hasText: longTitle });
    const buttons = ['raise', 'lower', 'reset'].map((action) => row.getByRole('button', { name: `${action} priority for ticket #22` }));
    const unlock = queue.getByRole('button', { name: 'Unlock priority controls' });
    await unlock.waitFor();
    assert.equal(await queue.getByRole('button', { name: /priority for ticket/ }).count(), 0);
    await queue.getByLabel('Control token').fill(token);
    await unlock.click();
    const reason = row.getByLabel('Reason for #22');
    await reason.waitFor();
    for (const button of buttons) {
      await button.waitFor();
      assert.ok(await button.isDisabled());
      await fits(button, width, 'priority action');
    }
    await reason.fill('   ');
    for (const button of buttons) assert.ok(await button.isDisabled());
    await reason.fill('Check priority controls without submitting');
    for (const button of buttons) await button.click({ trial: true });
    await fits(selector, width, 'repository selector');
    await fits(row, width, 'long queue row');
    await fits(reason.locator('../..'), width, 'priority form');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `document overflows by ${overflow}px at ${width}px`);
    assert.equal(mutations, 0, 'layout checks must not send a mutation');
    const actions = ['raise', 'lower', 'reset'];
    const reasons = actions.map((action) => `${action[0].toUpperCase()}${action.slice(1)} priority for deployment`);
    const priorities = [1, -1, 0];
    for (let index = 0; index < actions.length; index++) {
      const action = actions[index];
      const fetchesBefore = queueFetches.length;
      const button = row.getByRole('button', { name: `${action} priority for ticket #22` });
      await reason.fill(reasons[index]);
      assert.equal(await button.isEnabled(), true);
      await button.click();
      await queue.getByText('Priority updated.', { exact: true }).waitFor();
      await until(() => queueFetches.length > fetchesBefore, `queue refetch after ${action}`);
      await row.getByText(`Priority ${priorities[index]}`, { exact: false }).waitFor();
      assert.equal(await reason.inputValue(), '', `${action} must clear the reason after success`);
      assert.equal(await queue.getByText('Priority updated.', { exact: true }).isVisible(), true);
    }
    assert.equal(mutations, 3, 'expected exactly three priority mutations');
    assert.equal(priorityRequests.length, 3, 'expected three priority submissions');
    for (const request of priorityRequests) {
      assert.equal(request.authorization, `Bearer ${token}`);
      assert.ok(String(request.contentType).toLowerCase().startsWith('application/json'));
      assert.equal(request.body.repository, repositories[1]);
      assert.equal(request.body.issue, 22);
      assert.ok(typeof request.body.reason === 'string' && request.body.reason.trim() !== '');
    }
    assert.deepEqual(priorityRequests.map((request) => request.body.action), actions);
    assert.deepEqual(priorityRequests.map((request) => request.body.reason), reasons);
    assert.equal(new Set(priorityRequests.map((request) => request.body.reason)).size, 3);
    console.log(`PASS Queue layout at ${width}px`);
  } finally {
    await page.close();
  }
}

async function main() {
  const server = createServer((req, res) => {
    respond(req, res).catch((error) => {
      console.error(error);
      res.writeHead(500).end();
    });
  });
  let browser;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = await chromium.launch();
    for (const width of [1440, 390]) {
      try {
        await check(browser, `http://127.0.0.1:${server.address().port}`, width);
      } catch (error) {
        console.error(`FAIL Queue layout at ${width}px:`, error);
        process.exitCode = 1;
      }
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      await new Promise((done) => server.close(done));
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
