const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { extname, resolve } = require('node:path');
const { chromium } = require('playwright');

const repositories = ['sample/alpha', 'sample/beta'];
const generated = '2026-01-01T12:00:00Z';
const totals = {
  merged: 0, merged_without_human: 0, blocked: 0, split: 0,
  merge_seconds: { median: null, p90: null }, rounds_per_merged: null,
  rounds_without_commit: 0, review_retries: 0, error_retries: 0, infra_failures: 0,
  infra_by_kind: {}, cost: 0, tokens: null,
  revert_rate: { merges: 0, reverted: 0, needed_human: 0, ratio: null },
};
const summary = { last_7_days: totals, last_30_days: totals, tiers: {} };
const dashboard = {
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
};
const longTitle = 'Review deployment readiness and validate all repository configuration before releasing ' + 'x'.repeat(90);
const waitingReason = 'Waiting for an upstream dependency to finish before available worker capacity can be assigned.';
const entry = (issue, title, reason = null) => ({
  issue, title, reason, url: null, kind: 'issue', priority: 0, priority_source: null, root: issue, queued_since: generated,
});
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
const priorityPath = '/api/control/priority';
const token = 'queue-layout-dummy';
let mutations = 0;

async function respond(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (req.method !== 'GET') {
    mutations++;
    return json({}, 405);
  }
  if (url.pathname === '/api/dashboard') return json(dashboard);
  if (url.pathname === priorityPath) {
    return req.headers.authorization === `Bearer ${token}`
      ? json({ raise: true, lower: true, reset: true })
      : json({ error: 'unauthorized' }, 401);
  }
  if (url.pathname === '/api/queue') {
    const repository = url.searchParams.get('repository');
    if (!repositories.includes(repository)) return json({}, 404);
    const beta = repository === repositories[1];
    return json({
      repository,
      running: beta ? [entry(21, 'Beta worker running')] : [],
      startable: beta ? [entry(22, longTitle)] : [],
      waiting: beta ? [entry(23, 'Beta dependency pending', waitingReason)] : [],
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

async function check(browser, base, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.setDefaultTimeout(5000);
  try {
    await page.goto(base);
    await page.getByRole('link', { name: 'Queue', exact: true }).click();
    const queue = page.getByRole('region', { name: 'Repository queue' });
    const selector = queue.getByRole('combobox', { name: 'Queue repository' });
    await selector.selectOption(repositories[1]);
    const selection = () => new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('repository');
    assert.equal(selection(), repositories[1]);
    await page.reload();
    await queue.getByText('Beta worker running', { exact: false }).waitFor();
    assert.equal(selection(), repositories[1]);
    assert.equal(await selector.inputValue(), repositories[1]);
    for (const [group, content] of [['Running', 'Beta worker running'], ['Startable', longTitle], ['Waiting', waitingReason]]) {
      const card = queue.getByText(`${group} (1)`, { exact: true }).locator('../..');
      await card.getByText(content, { exact: false }).waitFor();
    }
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
    assert.equal(mutations, 0, 'smoke must not send a mutation');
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
