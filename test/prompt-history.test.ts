import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { type TestContext, test } from 'node:test';
import {
  buildPrompt,
  GIT_AUTH_RULE_HEADING,
  historyBlockLines,
  type PromptHistory,
  readPromptHistory,
} from '../src/agent/prompt.ts';
import {
  buildDigest,
  historyRepositoryDir,
  historyRoot,
  RunHistory,
  type RunHistorySnapshot,
} from '../src/agent/run-history.ts';
import { loadConfig } from '../src/config.ts';
import type { DirectConfig, ForgeEvent } from '../src/types.ts';
import { build, ctx, event as directEvent, starts } from './helpers/direct.ts';

const repository = 'owner/hello';

const baseEnv = (): Record<string, string> => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repository,
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' },
  }),
  FORGE_TOKEN: 'tok',
  FORGE_URL: 'https://forge.example',
});

const issueEvent = (number: number): ForgeEvent => ({
  type: 'issues.labeled',
  source: 'forgejo',
  label: 'ai:ready',
  delivery_id: 'delivery' + number,
  repository: { full_name: repository, clone_url: null, html_url: null, default_branch: 'main' },
  sender: { login: 'marcel' },
  issue: { number, title: 'Task ' + number, body: 'Do it', html_url: null, comments: 0, labels: ['ai:ready'] },
});

const config = (): DirectConfig => loadConfig(baseEnv()) as DirectConfig;

const firstLine = (dir: string, total: number, kinds: string): string =>
  `Earlier runs of this ticket: ${total} (${kinds}). Their digests are in ${dir}/; read them only when you need what was tried or found before, instead of exploring again.`;

test('renders counts per kind in the fixed order and the dir as given', () => {
  const lines = historyBlockLines({
    dir: '/tmp/runs/owner-hello/7',
    counts: { round: 3, 'review NOT OK': 1, worker: 2, planner: 0 },
    current: 'worker',
  });

  assert.deepEqual(lines, [firstLine('/tmp/runs/owner-hello/7', 6, 'worker, review NOT OK, round')]);
});

test('round and ci_fix start with the last review and round digest', () => {
  for (const current of ['round', 'ci_fix'] as const) {
    const lines = historyBlockLines({ dir: '/h', counts: { worker: 1 }, current });
    assert.deepEqual(lines, [
      firstLine('/h', 1, 'worker'),
      '',
      'Start with the last review digest and the last round digest.',
    ]);
  }
});

test('re_review starts with the previous review digest', () => {
  const lines = historyBlockLines({ dir: '/h', counts: { worker: 1 }, current: 're_review' });

  assert.deepEqual(lines, [firstLine('/h', 1, 'worker'), '', 'Start with the digest of the previous review.']);
});

test('planner_handback starts with the failed worker run digest', () => {
  const lines = historyBlockLines({ dir: '/h', counts: { planner: 1 }, current: 'planner_handback' });

  assert.deepEqual(lines, [firstLine('/h', 1, 'planner'), '', 'Start with the digest of the failed worker run.']);
});

test('epic_review starts with the sub-issue digests under root', () => {
  const lines = historyBlockLines({ dir: '/h', counts: { 'epic review': 1 }, current: 'epic_review' });

  assert.deepEqual(lines, [
    firstLine('/h', 1, 'epic review'),
    '',
    'Start with the digests of the sub-issues (under root/).',
  ]);
});

test('worker adds no start line', () => {
  const lines = historyBlockLines({ dir: '/h', counts: { worker: 1 }, current: 'worker' });

  assert.deepEqual(lines, [firstLine('/h', 1, 'worker')]);
});

test('returns no block when history is undefined', () => {
  assert.deepEqual(historyBlockLines(undefined), []);
});

test('returns no block when every count is zero', () => {
  assert.deepEqual(historyBlockLines({ dir: '/h', counts: { worker: 0, round: 0 }, current: 'round' }), []);
});

test('names each kind once whatever the counts shape', () => {
  const lines = historyBlockLines({
    dir: '/h',
    counts: { worker: 1, 'review OK': 2, 'CI fix': 3 },
    current: 'worker',
  });

  assert.deepEqual(lines, [firstLine('/h', 6, 'worker, review OK, CI fix')]);
});

test('buildPrompt is unchanged when history is omitted or undefined', () => {
  const event = issueEvent(7);
  const direct = config();

  assert.equal(buildPrompt(event, direct), buildPrompt(event, direct, null, [], undefined, null, undefined));
});

test('buildPrompt inserts the block between the prompt body and the git auth rule', () => {
  const event = issueEvent(7);
  const direct = config();
  const history: PromptHistory = { dir: '/abs/history', counts: { worker: 1 }, current: 'round' };
  const block = historyBlockLines(history).join('\n');
  const without = buildPrompt(event, direct);
  const withBlock = buildPrompt(event, direct, null, [], undefined, null, history);

  assert.equal(withBlock, without.replace('\n' + GIT_AUTH_RULE_HEADING, '\n\n' + block + '\n' + GIT_AUTH_RULE_HEADING));
});

test('the history block renders only dir, counts and current, never extra fields', () => {
  const event = issueEvent(7);
  const history = {
    dir: '/abs/history',
    counts: { worker: 1 },
    current: 'worker',
    marker: 'UNRENDERED-MARKER',
    digests: ['digest text that must not be quoted'],
  } as PromptHistory & { marker: string; digests: string[] };
  const prompt = buildPrompt(event, config(), null, [], undefined, null, history);

  assert.ok(prompt.includes('/abs/history/'));
  assert.equal(prompt.includes('UNRENDERED-MARKER'), false);
  assert.equal(prompt.includes('digest text'), false);
  assert.deepEqual(historyBlockLines(history), [firstLine('/abs/history', 1, 'worker')]);
});

let digestCounter = 0;
const digestName = (): string => 'conversation-' + (digestCounter++).toString(16).padStart(64, '0') + '.md';

const message = (text: string) => ({
  kind: 'MessageEvent',
  source: 'agent',
  llm_message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const verdict = (value: 'OK' | 'NOT OK') => message('## Verdict: ' + value + '\nlooks good');

const workspace = async (t: TestContext): Promise<{ fsRoot: string; issueDir: string }> => {
  const fsRoot = await mkdtemp(join(tmpdir(), 'prompt-history-'));
  t.after(() => rm(fsRoot, { recursive: true, force: true }));
  const issueDir = join(fsRoot, '.forgehands', 'history', historyRepositoryDir(repository), '7');
  return { fsRoot, issueDir };
};

const publish = async (
  dir: string,
  snapshot: Partial<RunHistorySnapshot> = {},
  events: unknown[] = [],
  name: string = digestName(),
): Promise<void> => {
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, name),
    buildDigest(
      {
        repository,
        issue: 7,
        label: 'ai:ready',
        kind: 'issue',
        finished: 1_000,
        result: 'finished',
        ...snapshot,
      },
      events,
    ),
  );
};

const read = (fsRoot: string, enabled = true) =>
  readPromptHistory({
    fsRoot,
    promptRoot: '/agent/workspace',
    repository,
    issue: 7,
    current: 'worker',
    enabled,
    isPlannerLabel: (label) => label === 'ai:plan',
  });

test('reads counts per run kind from the published digests', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  await publish(issueDir);
  await publish(issueDir, { label: 'ai:ready' });
  await publish(issueDir, { label: 'ai:plan' });
  await publish(issueDir, { kind: 'pull_request' }, [verdict('NOT OK')]);
  await publish(issueDir, { kind: 'pull_request' });
  await publish(issueDir, { kind: 'ci_success' }, [verdict('OK')]);
  await publish(issueDir, { kind: 'ci_failure' }, [], '2026-01-02T03:04:05.000Z-legacy-run.md');
  await publish(issueDir, { kind: 'epic_done' });
  await publish(issueDir, { kind: 'conflict' });
  await publish(join(issueDir, 'root'), { issue: 1, kind: 'epic_done' });

  assert.deepEqual(await read(fsRoot), {
    dir: posix.join('/agent/workspace', '.forgehands', 'history', historyRepositoryDir(repository), '7'),
    counts: {
      worker: 2,
      planner: 1,
      'review NOT OK': 1,
      round: 1,
      'review OK': 1,
      'CI fix': 1,
      'epic review': 2,
    },
    current: 'worker',
  });
});

test('returns undefined for an empty or missing issue directory', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  await mkdir(issueDir, { recursive: true });
  assert.equal(await read(fsRoot), undefined);

  assert.equal(
    await readPromptHistory({
      fsRoot,
      promptRoot: '/agent/workspace',
      repository,
      issue: 8,
      current: 'worker',
      enabled: true,
      isPlannerLabel: () => false,
    }),
    undefined,
  );
});

test('returns undefined when disabled even though digests exist', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  await publish(issueDir);
  assert.equal(await read(fsRoot, false), undefined);
});

test('ignores a symlinked digest', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  const outside = join(fsRoot, 'outside.md');
  await writeFile(
    outside,
    buildDigest({ repository, issue: 7, label: 'ai:plan', kind: 'issue', finished: 1_000, result: 'finished' }, []),
  );
  await mkdir(issueDir, { recursive: true });
  await symlink(outside, join(issueDir, digestName()));
  await publish(issueDir);

  const result = await read(fsRoot);
  assert.deepEqual(result?.counts, { worker: 1 });
});

test('returns counts and paths only, never digest text', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  const marker = 'DIGEST-ONLY-MARKER-6c1f';
  await publish(issueDir, { kind: 'pull_request' }, [verdict('OK'), message('final summary ' + marker)]);

  const result = await read(fsRoot);
  assert.deepEqual(result?.counts, { 'review OK': 1 });
  assert.equal(JSON.stringify(result).includes(marker), false);
});

test('reads the layout the real publish step writes', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'prompt-history-publish-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const history = new RunHistory({
    jobsFile: join(base, 'source', 'jobs.json'),
    api: async () => {
      throw new Error('publish needs no API call');
    },
    logger: { error: () => undefined },
    secrets: () => [],
  });
  const source = join(history.root, historyRepositoryDir(repository), '7');
  await mkdir(source, { recursive: true });
  await writeFile(
    join(source, 'conversation-' + 'ab'.repeat(32) + '.md'),
    buildDigest(
      { repository, issue: 7, label: 'ai:ready', kind: 'pull_request', finished: 1_000, result: 'finished' },
      [verdict('OK')],
    ),
  );
  const workspaceRoot = join(base, 'workspace');
  await history.publish({ workspaceRoot, repository, issue: 7 });

  assert.deepEqual(await read(workspaceRoot), {
    dir: posix.join('/agent/workspace', '.forgehands', 'history', historyRepositoryDir(repository), '7'),
    counts: { 'review OK': 1 },
    current: 'worker',
  });
});

const readProject = (fsRoot: string, current: PromptHistory['current'], enabled = true) =>
  readPromptHistory({
    fsRoot,
    promptRoot: '/projects',
    repository,
    issue: 7,
    current,
    enabled,
    isPlannerLabel: (label) => label === 'ai:plan',
  });

test('buildPrompt carries the block read from real digests, with counts per kind and the workspace path', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  await publish(issueDir);
  await publish(issueDir, { label: 'ai:plan' });
  await publish(issueDir, { kind: 'pull_request' }, [verdict('NOT OK')]);
  await publish(issueDir, { kind: 'ci_failure' });
  await publish(join(issueDir, 'root'), { issue: 1, kind: 'epic_done' });

  const history = await readProject(fsRoot, 'round');
  const prompt = buildPrompt(issueEvent(7), config(), null, [], undefined, null, history);

  assert.deepEqual(history?.counts, {
    worker: 1,
    planner: 1,
    'review NOT OK': 1,
    'CI fix': 1,
    'epic review': 1,
  });
  assert.ok(history?.dir);
  assert.ok(history?.dir.endsWith('/.forgehands/history/owner__hello/7'));
  assert.ok(
    prompt.includes(
      'Earlier runs of this ticket: 5 (worker, planner, review NOT OK, CI fix, epic review). Their digests are in /projects/.forgehands/history/owner__hello/7/',
    ),
  );
  assert.ok(prompt.includes('Start with the last review digest and the last round digest.'));
});

test('buildPrompt carries no block without digests and stays byte-identical to the plain prompt', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  await mkdir(issueDir, { recursive: true });

  const history = await readProject(fsRoot, 'worker');

  assert.equal(history, undefined);
  assert.equal(
    buildPrompt(issueEvent(7), config(), null, [], undefined, null, history),
    buildPrompt(issueEvent(7), config()),
  );
});

test('RUN_HISTORY=0 reads nothing and leaves the whole prompt as it was', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  await publish(issueDir);

  const history = await readProject(fsRoot, 'worker', false);

  assert.equal(history, undefined);
  assert.equal(
    buildPrompt(issueEvent(7), config(), null, [], undefined, null, history),
    buildPrompt(issueEvent(7), config()),
  );
});

test('the prompt never contains digest text', async (t) => {
  const { fsRoot, issueDir } = await workspace(t);
  const marker = 'PROMPT-MUST-NOT-CONTAIN-THIS-4f2a';
  await publish(issueDir, { kind: 'pull_request' }, [verdict('OK'), message('final summary ' + marker)]);

  const history = await readProject(fsRoot, 're_review');
  const prompt = buildPrompt(issueEvent(7), config(), null, [], undefined, null, history);

  assert.ok(prompt.includes('Earlier runs of this ticket: 1 (review OK)'));
  assert.equal(prompt.includes(marker), false);
});

// The shared direct-mode fixture is untyped on purpose (test/helpers/direct.ts), so its loose types are narrowed here.
const fixtureDir = (): string => ctx.dir as unknown as string;
const direct = (label: string, number: number): ForgeEvent => directEvent(label, number) as unknown as ForgeEvent;

test('a started conversation carries the history block read after the workspace publish', async () => {
  const dir = join(historyRoot(join(fixtureDir(), 'jobs.json')), historyRepositoryDir(repository), '7');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, digestName()),
    buildDigest({ repository, issue: 7, label: 'ai:ready', kind: 'issue', finished: 1_000, result: 'finished' }, []),
  );
  const { dispatcher } = await build({
    WORKSPACE_CLEANUP_DIR: join(fixtureDir(), 'workspace'),
    RUN_HISTORY: '1',
  });

  await dispatcher.enqueue(direct('ai:ready', 7));
  await dispatcher.tick();

  const text = starts()[0].body.initial_message.content[0].text;
  assert.match(text, /Earlier runs of this ticket: 1 \(worker\)/);
  assert.ok(text.includes('/projects/.forgehands/history/owner__hello/7/'));
});

test('a planner run that took a ticket back starts with the failed worker digest', async () => {
  const dir = join(historyRoot(join(fixtureDir(), 'jobs.json')), historyRepositoryDir(repository), '7');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, digestName()),
    buildDigest({ repository, issue: 7, label: 'ai:ready', kind: 'issue', finished: 1_000, result: 'finished' }, []),
  );
  const { dispatcher, jobs } = await build({
    WORKSPACE_CLEANUP_DIR: join(fixtureDir(), 'workspace'),
    RUN_HISTORY: '1',
    SPLIT_LABEL: 'ai:plan',
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' },
      'ai:plan': { profile: '11111111-1111-4111-8111-111111111111', tier: 'strong' },
    }),
  });
  jobs.add({
    key: 'owner/hello#7:ai:ready',
    label: 'ai:ready',
    event: direct('ai:ready', 7),
    status: 'failed',
    result: 'handback',
    split_at: 1_000_000,
    created: 1_000_000,
  });

  await dispatcher.enqueue(direct('ai:plan', 7));
  await dispatcher.tick();

  const text = starts()[0].body.initial_message.content[0].text;
  assert.ok(text.includes('Start with the digest of the failed worker run.'));
});
