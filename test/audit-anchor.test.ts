// @ts-nocheck -- the fake forge is deliberately loose
// AUDIT_ANCHOR_* (#1621): the newest audit link goes to a repository outside the ledger once an hour.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditAnchor } from '#src/agent/audit-anchor.js';
import { loadConfig } from '#src/config.js';
import { Scope } from '#src/runtime/container.js';
import { registerDispatcher } from '#src/runtime/dispatcher.js';
import { createCheckRegistry } from '#src/runtime/extensions.js';
import { createStateFiles } from '#src/runtime/files.js';
import {
  auditAnchorService,
  checkRegistryService,
  clockService,
  directConfig,
  fetchService,
  jobLedger,
  loggerService,
  stateFilesService,
} from '#src/runtime/tokens.js';
import { createForgeWithAccess } from '#src/forge/index.js';
import { checkpointPath, checkpointText, parseCheckpoint } from '#src/store/audit-checkpoint.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, env } from './helpers/direct.ts';

const HOUR = 60 * 60_000;
const TOKEN = 'anchor-token-of-its-own';
const ON = { AUDIT_ANCHOR_REPO: 'Audit/Anchor', AUDIT_ANCHOR_TOKEN: TOKEN };
const configOf = (extra = {}) => loadConfig(env({ ...ON, ...extra }));

// The forge client is the real one; only the wire is a double, so the calls and the credential are those of production.
async function setup({ extra = {}, files = new Map() } = {}) {
  const config = configOf(extra);
  const jobs = new JobStore(join(ctx.dir, 'anchor.json'));
  await jobs.load();
  const t = { config, jobs, files, requests: [], lines: [], time: Date.UTC(2027, 0, 2), count: 0, fail: null };
  const send = async (url, request) => {
    const { pathname, searchParams } = new URL(url);
    const body = request.body ? JSON.parse(request.body) : undefined;
    t.requests.push({
      method: request.method,
      pathname,
      body,
      auth: new Headers(request.headers).get('authorization'),
    });
    if (t.fail === 'before') throw new Error('connection refused');
    const path = decodeURIComponent(pathname.split('/contents/')[1]);
    if (request.method === 'GET') {
      assert.equal(searchParams.get('ref'), config.auditAnchor.branch);
      const content = t.files.get(path);
      if (content === undefined) return new Response('{}', { status: 404 });
      return Response.json({ type: 'file', sha: 'x', content });
    }
    assert.equal(t.files.has(path), false, 'an anchor file is never replaced');
    t.files.set(path, body.content);
    if (t.fail === 'after') throw new Error('socket hang up');
    return Response.json({ commit: { sha: 'c'.repeat(40) } }, { status: 201 });
  };
  const logger = { error: (...args) => t.lines.push(args.join(' ')) };
  Object.assign(t, { send, logger });
  t.restart = () => {
    const forge = createForgeWithAccess(config, { url: config.forgeAccess.url, token: TOKEN }, send);
    t.anchor = new AuditAnchor({ config, jobs, logger, now: () => t.time }, forge);
  };
  t.record = async () => {
    t.count += 1;
    assert.ok(
      jobs.recordAudit({
        sourceKey: { producer: 'forgejo', repository: 'owner/secret-name', review: t.count },
        correlationId: 'owner/secret-name#pr12',
        repository: 'owner/secret-name',
        pullRequest: 12,
        actor: 'agent',
        source: 'forgejo',
        type: 'review',
        outcome: 'accepted',
        reasonCode: 'accepted',
        occurredAt: t.time,
      }),
    );
    await jobs.write(t.time);
  };
  t.writes = () => t.requests.filter(({ method }) => method !== 'GET');
  t.restart();
  return t;
}

test('audit anchor: the newest link is written once an hour and only when it changed', async () => {
  const t = await setup();
  await t.anchor.run();
  assert.equal(t.requests.length, 0, 'an empty timeline has nothing to anchor');
  t.time += HOUR;
  await t.record();
  await t.record();
  await t.anchor.run();
  assert.deepEqual([...t.files.keys()], ['anchors/000000000002.json']);

  await t.record();
  t.time += HOUR - 1;
  await t.anchor.run();
  assert.equal(t.writes().length, 1, 'not before the hour is over');
  t.time += 1;
  await t.anchor.run();
  assert.deepEqual([...t.files.keys()], ['anchors/000000000002.json', 'anchors/000000000003.json']);

  const before = t.requests.length;
  t.time += HOUR;
  await t.anchor.run();
  assert.equal(t.requests.length, before, 'an unchanged link makes no request');
  assert.deepEqual(t.lines, []);
});

test('audit anchor: a checkpoint carries the link and nothing of the event, with the token of the anchor account', async () => {
  const t = await setup({ extra: { AUDIT_ANCHOR_BRANCH: 'audit/log' } });
  await t.record();
  await t.anchor.run();
  const [{ pathname, body, auth }] = t.writes();
  assert.equal(pathname, '/api/v1/repos/audit/anchor/contents/anchors/000000000001.json');
  assert.equal(body.branch, 'audit/log');
  const text = Buffer.from(body.content, 'base64').toString();
  const [event] = t.jobs.auditSnapshot().events;
  assert.deepEqual(JSON.parse(text), { version: 1, sequence: 1, chainHash: event.chainHash });
  assert.doesNotMatch(text + body.message, /secret-name|agent|review/);
  for (const request of t.requests) assert.match(request.auth, new RegExp(TOKEN + '$'));
});

test('audit anchor: a write whose answer was lost and a restart find the file instead of writing it again', async () => {
  const t = await setup();
  await t.record();
  t.fail = 'after';
  await t.anchor.run();
  assert.equal(t.lines.length, 1);
  assert.match(t.lines[0], /could not anchor the audit chain in audit\/anchor: /);
  assert.doesNotMatch(t.lines[0], new RegExp(TOKEN));
  t.fail = null;
  t.time += 5 * 60_000;
  await t.anchor.run();
  t.restart();
  await t.anchor.run();
  assert.equal(t.writes().length, 1);
  assert.equal(t.lines.length, 1);
});

test('audit anchor: a failed write is logged and repeated after five minutes', async () => {
  const t = await setup();
  await t.record();
  t.fail = 'before';
  await t.anchor.run();
  const tried = t.requests.length;
  t.fail = null;
  t.time += 5 * 60_000 - 1;
  await t.anchor.run();
  assert.equal(t.requests.length, tried);
  t.time += 1;
  await t.anchor.run();
  assert.equal(t.files.size, 1);
});

test('audit anchor: another link under the same record is reported and never replaced', async () => {
  const foreign = Buffer.from(checkpointText({ sequence: 1, chainHash: 'b'.repeat(64) })).toString('base64');
  const files = new Map([['anchors/000000000001.json', foreign]]);
  const t = await setup({ files });
  await t.record();
  await t.anchor.run();
  assert.match(t.lines[0], /AUDIT ANCHOR MISMATCH: anchors\/000000000001\.json in audit\/anchor/);
  assert.equal(t.writes().length, 0);
  t.time += HOUR;
  await t.anchor.run();
  assert.equal(t.lines.length, 2, 'it is reported again while it lasts');
  await t.record();
  t.time += HOUR;
  await t.anchor.run();
  assert.equal(t.files.size, 2, 'later records are anchored all the same');
});

test('audit anchor: the service of the composition root writes with the anchor token, not with the forge token', async () => {
  const t = await setup();
  await t.record();
  const scope = new Scope();
  scope.value(directConfig, t.config);
  scope.value(jobLedger, t.jobs);
  scope.value(fetchService, t.send);
  scope.value(loggerService, t.logger);
  scope.value(clockService, () => t.time);
  scope.value(stateFilesService, createStateFiles());
  scope.value(checkRegistryService, createCheckRegistry());
  registerDispatcher(scope);
  await scope.resolve(auditAnchorService).run();
  await scope.dispose();
  assert.equal(t.files.size, 1);
  for (const request of t.requests) assert.match(request.auth, new RegExp(TOKEN + '$'));
});

test('audit anchor: a dry run sends nothing, and without the settings there is no anchor', async () => {
  const t = await setup({ extra: { DRY_RUN: '1' } });
  await t.record();
  await t.anchor.run();
  assert.equal(t.requests.length, 0);
  assert.equal(loadConfig(env()).auditAnchor, null);
});

test('audit anchor: a checkpoint file is only accepted under its own name and in the known format', () => {
  const checkpoint = { sequence: 7, chainHash: 'a'.repeat(64) };
  const text = checkpointText(checkpoint);
  assert.deepEqual(parseCheckpoint(checkpointPath(7), text), checkpoint);
  for (const [path, content] of [
    [checkpointPath(8), text],
    ['anchors/7.json', text],
    [checkpointPath(7), text.replace('"version": 1', '"version": 2')],
    [checkpointPath(7), text.replace('aaaa', 'zzzz')],
    [checkpointPath(7), 'not json'],
  ])
    assert.equal(parseCheckpoint(path, content), null, path + content);
});

test('audit anchor: the settings are checked at start', () => {
  const target = configOf().auditAnchor;
  assert.deepEqual(target, { repository: 'audit/anchor', branch: 'main', token: TOKEN });
  const refused = [
    [{ AUDIT_ANCHOR_TOKEN: undefined }, /must be set together/],
    [{ AUDIT_ANCHOR_REPO: undefined }, /must be set together/],
    [
      { AUDIT_ANCHOR_REPO: undefined, AUDIT_ANCHOR_TOKEN: undefined, AUDIT_ANCHOR_BRANCH: 'x' },
      /AUDIT_ANCHOR_BRANCH needs/,
    ],
    [{ AUDIT_ANCHOR_REPO: 'anchor' }, /one owner\/repository/],
    [{ AUDIT_ANCHOR_REPO: 'owner/hello' }, /must not be in ALLOWED_REPOS/],
    [{ AUDIT_ANCHOR_BRANCH: '../x' }, /must be a branch name/],
    [{ AUDIT_ANCHOR_TOKEN: 'short' }, /16 to 512 characters/],
    [{ AUDIT_ANCHOR_TOKEN: 'tok-secret-value' }, /differ from every other secret/],
    [{ STATUS_TOKEN: TOKEN }, /differ from every other secret/],
    [{ AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,OTHER', OTHER: TOKEN }, /differ from every other secret/],
    [{ AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,AUDIT_ANCHOR_TOKEN' }, /AGENT_SECRETS must not name AUDIT_ANCHOR_TOKEN/],
    [{ FORGE: 'gitlab' }, /needs FORGE=forgejo or gitea/],
  ];
  for (const [extra, message] of refused)
    assert.throws(
      () => configOf(extra),
      (error) => message.test(error.message) && !error.message.includes(TOKEN),
      JSON.stringify(Object.keys(extra)) + ' ' + message,
    );
});
