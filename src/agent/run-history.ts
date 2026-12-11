import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { redact } from '../utils/redact.ts';

export interface RunHistorySnapshot {
  repository: string;
  issue: number;
  pr?: number;
  label: string;
  kind: string;
  tier?: string;
  started?: number;
  finished: number;
  result: string;
  conversationId?: string;
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;
const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const timestamp = (value: unknown): number => {
  const stamp = text(value);
  // SDK timestamps without an offset represent UTC, not the digest host's local time.
  return stamp ? Date.parse(/T\d\d:\d\d:\d\d(?:\.\d+)?$/.test(stamp) ? stamp + 'Z' : stamp) : NaN;
};
const iso = (time: number): string => new Date(time).toJSON() ?? 'unknown';
const singleLine = (value: string): string => value.replace(/[\r\n\t]/g, ' ').trim();
const block = (value: string): string =>
  value
    .split(/\r\n?|\n/)
    .map((line) => '    ' + line)
    .join('\n');

function clip(value: string, limit: number, size: (char: string) => number = Buffer.byteLength): string {
  let index = 0;
  for (const char of value) {
    limit -= size(char);
    if (limit < 0) break;
    index += char.length;
  }
  return value.slice(0, index);
}

function textParts(content: unknown): string[] {
  return Array.isArray(content)
    ? content.flatMap((value: unknown) => {
        const part = fields(value);
        return part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [];
      })
    : [];
}

function orderEvents(events: readonly unknown[]): Fields[] {
  const valid = events.map(fields).filter((event) => event !== undefined);
  const dated = valid
    .map((event) => ({ event, time: timestamp(event.timestamp) }))
    .filter(({ time }) => Number.isFinite(time))
    .sort((a, b) => a.time - b.time);
  let next = 0;
  return valid.map((event) => (Number.isFinite(timestamp(event.timestamp)) ? dated[next++]!.event : event));
}

function terminalObservation(event: Fields): Fields | undefined {
  const observation = fields(event.observation);
  if (
    event.kind === 'ObservationEvent' &&
    (observation?.kind === 'TerminalObservation' || observation?.kind === 'CmdOutputObservation')
  ) {
    return observation;
  }
}

function exitCode(observation: Fields | undefined): number | undefined {
  const code = observation?.exit_code ?? fields(observation?.metadata)?.exit_code;
  return typeof code === 'number' && Number.isInteger(code) && code !== -1 ? code : undefined;
}

// The options of `git push` a digest still reads a push from; any other option, abbreviated or not, makes the push unproven.
const SAFE_PUSH_OPTIONS = new Set([
  '-u',
  '--set-upstream',
  '--porcelain',
  '-f',
  '--force',
  '--force-with-lease',
  '--force-if-includes',
  '-q',
  '--quiet',
  '-v',
  '--verbose',
  '--no-verify',
  '--progress',
  '--no-progress',
]);

function pushed(command: string, observation: Fields | undefined): string | undefined {
  // A zero shell status is not proof of a ref update. Require Git's status report as well, and attribute a push only to a plain
  // `git push` whose argv is literal: no quoting, escapes, expansions or compound shell syntax, and only options that cannot turn the push
  // into a dry run (Git accepts abbreviations, `-n` and clusters of short options, so options are allowed by list, not refused by pattern).
  const words = command.trim().split(/\s+/);
  if (
    exitCode(observation) !== 0 ||
    words[0] !== 'git' ||
    words[1] !== 'push' ||
    !words.every((word) => /^[\w./:@=+,-]+$/.test(word)) ||
    !words.slice(2).every((word) => !word.startsWith('-') || SAFE_PUSH_OPTIONS.has(word.split('=')[0]!))
  )
    return;
  let report = false;
  let update: string | undefined;
  for (const line of textParts(observation?.content).join('\n').split(/\r?\n/)) {
    if (line.startsWith('To ')) report = true;
    if (!report) continue;
    const normal =
      /^ ([ *+])\s+(\[new branch\]|[a-f\d]{4,64}\.{2,3}[a-f\d]{4,64})\s+\S+ -> ([\w./-]+)\s*(?:\(forced update\))?\s*$/.exec(
        line,
      );
    const porcelain =
      /^([ *+])\t[^\s:]+:refs\/heads\/([\w./-]+)\t(\[new branch\]|[a-f\d]{4,64}\.{2,3}[a-f\d]{4,64})(?: \(forced update\))?$/.exec(
        line,
      );
    if (!normal && !porcelain) continue;
    const branch = normal?.[3] ?? porcelain![2]!;
    const commit = /\.+([a-f\d]+)$/.exec(normal?.[2] ?? porcelain![3]!)?.[1];
    update = commit ? `${branch} (${commit})` : branch;
  }
  return update;
}

export function buildDigest(run: RunHistorySnapshot, events: readonly unknown[], secrets?: string[]): string {
  const clean = (value: string): string => redact(value, secrets).replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  const short = (value: string): string => clip(singleLine(clean(value)), 256);
  const header = [
    '# Run history',
    '',
    block(
      [
        `Repository: ${short(run.repository)}`,
        `Issue: #${run.issue}`,
        ...(run.pr === undefined ? [] : [`PR: #${run.pr}`]),
        `Label: ${short(run.label)}`,
        `Kind: ${short(run.kind)}`,
        ...(run.tier === undefined ? [] : [`Tier: ${short(run.tier)}`]),
        ...(run.started === undefined ? [] : [`Started: ${iso(run.started)}`]),
        `Finished: ${iso(run.finished)}`,
        `Result: ${short(run.result)}`,
        ...(run.conversationId === undefined ? [] : [`Conversation: ${short(run.conversationId)}`]),
      ].join('\n'),
    ),
  ].join('\n');
  const ordered = orderEvents(events);
  const byAction = new Map<string, Fields>();
  const byCall = new Map<string, Fields>();
  for (const event of ordered) {
    if (!terminalObservation(event)) continue;
    const actionId = text(event.action_id) ?? text(event.parent_id);
    const callId = text(event.tool_call_id);
    if (actionId) byAction.set(actionId, event);
    if (callId) byCall.set(callId, event);
  }

  let finalMessage: string | undefined;
  let verdict: string | undefined;
  let lastError: { code: string; detail: string } | undefined;
  let push: string | undefined;
  const paths = new Set<string>();
  const commands: string[] = [];
  for (const event of ordered) {
    if (event.kind === 'MessageEvent' && (event.source === 'agent' || event.source === 'assistant')) {
      const message = fields(event.llm_message);
      if (message?.role !== 'assistant') continue;
      const body = textParts(message.content).join('\n');
      if (!body.trim()) continue;
      // A configured secret can cross the boundary of a verdict line.
      finalMessage = clean(body);
      for (const line of finalMessage.split(/\r?\n/)) {
        if (/^## (?:Verdict|Security review):/.test(line)) verdict = line;
      }
    } else if (event.kind === 'ConversationErrorEvent') {
      if (typeof event.code === 'string' && typeof event.detail === 'string')
        lastError = { code: event.code, detail: event.detail };
    } else if (event.kind === 'ActionEvent') {
      const action = fields(event.action);
      const path = text(action?.path);
      if (
        path &&
        (action?.kind === 'FileEditAction' ||
          (action?.kind === 'FileEditorAction' &&
            ['create', 'str_replace', 'insert', 'undo_edit'].some((edit) => edit === action.command)))
      )
        paths.add(short(path));
      if (action?.kind !== 'TerminalAction' && action?.kind !== 'CmdRunAction') continue;
      const command = text(action.command);
      if (!command?.trim() || action.is_input === true || action.reset === true) continue;
      const id = text(event.id);
      const call = text(event.tool_call_id);
      const linked = id ? byAction.get(id) : undefined;
      const called = call ? byCall.get(call) : undefined;
      const calledAction = called && (text(called.action_id) ?? text(called.parent_id));
      const fallback = !calledAction || calledAction === id ? called : undefined;
      const match = linked ?? fallback;
      const observation = match && terminalObservation(match);
      push = pushed(command, observation) ?? push;
      commands.push(`${clip(singleLine(clean(command)), 200, () => 1)} (exit: ${exitCode(observation) ?? 'unknown'})`);
    }
  }

  let digest = header;
  const section = (title: string, body: string): void => {
    digest += `\n\n## ${title}\n\n${block(body)}`;
  };
  if (finalMessage) digest += '\n\n## Final message\n\n' + clip(block(clip(finalMessage, 2_048)), 3_072);
  if (verdict) section('Review', clip(singleLine(verdict), 256));
  if (lastError) section('Last error', `${short(lastError.code)}: ${clip(singleLine(clean(lastError.detail)), 512)}`);
  if (push) section('Push', short(push));
  const edits = [...paths].filter(Boolean).join('\n');
  if (edits) section('Edited files', clip(edits, 768));
  const recent: string[] = [];
  let available = 8_192 - Buffer.byteLength(digest) - Buffer.byteLength('\n\n## Commands\n\n');
  for (const command of commands.slice(-30).reverse()) {
    const bytes = Buffer.byteLength(block(command)) + 1;
    if (bytes > available) break;
    recent.push(command);
    available -= bytes;
  }
  if (recent.length) section('Commands', recent.reverse().join('\n'));
  return clip(digest, 8_192);
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const COMPONENT = /^[A-Za-z0-9._-]+$/;
const LABEL = /^[A-Za-z0-9._:-]+$/;
const DIGEST = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)-[A-Za-z0-9._:-]+\.md$/;

export function historyRoot(jobsFile: string): string {
  return join(dirname(jobsFile), 'history');
}

interface HistoryOptions {
  jobsFile: string;
  api: (method: string, path: string, body: undefined, repository: string) => Promise<Response>;
  logger: { error: (message: string) => void };
  secrets: () => string[];
}

function component(value: string, pattern: RegExp): string {
  if (value.length > 100 || value === '.' || value === '..' || !pattern.test(value))
    throw new Error('invalid history path component');
  return value;
}

// Directories are owned by the service; untrusted input is never used above the configured ledger root.
async function privateDir(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (!(await isPrivateDir(path))) throw new Error('history path is not a private directory');
}

async function isPrivateDir(path: string): Promise<boolean> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  return Boolean(
    stat?.isDirectory() && (stat.mode & 0o077) === 0 && (!process.getuid || stat.uid === process.getuid()),
  );
}

export class RunHistory {
  readonly root: string;
  private readonly options: HistoryOptions;
  private lastPrune?: number;
  private pruning = false;

  constructor(options: HistoryOptions) {
    this.options = options;
    this.root = resolve(historyRoot(options.jobsFile));
  }

  private async events(run: RunHistorySnapshot): Promise<unknown[]> {
    if (!run.conversationId) return [];
    const events: unknown[] = [];
    const seen = new Set<string>();
    let cursor = '';
    try {
      for (let page = 0; page < 5; page++) {
        const path =
          '/api/conversations/' +
          encodeURIComponent(run.conversationId) +
          '/events/search?limit=100&sort_order=TIMESTAMP_ASC' +
          (cursor ? '&page_id=' + encodeURIComponent(cursor) : '');
        const response = await this.options.api('GET', path, undefined, run.repository);
        if (!response.ok) throw new Error('history event request failed');
        const data = fields(await response.json());
        const next = data?.next_page_id;
        if (!Array.isArray(data?.items) || (next != null && typeof next !== 'string'))
          throw new Error('invalid history event page');
        events.push(...data.items.slice(0, 100));
        if (!next || seen.has(next)) break;
        seen.add(next);
        cursor = next;
      }
      return events;
    } catch {
      this.options.logger.error('could not read run history events');
      return [];
    }
  }

  async capture(run: RunHistorySnapshot): Promise<void> {
    let temporary: string | undefined;
    try {
      const parts = run.repository.split('/');
      if (parts.length !== 2 || !Number.isSafeInteger(run.issue) || run.issue < 1)
        throw new Error('invalid run history destination');
      // Keep ordinary names unchanged. Escape underscore runs and boundary underscores so two repositories cannot share a bucket.
      const ownerRepo = parts
        .map((part) => component(part, COMPONENT).replace(/^_+|_+$|__+/g, (match) => '%5F'.repeat(match.length)))
        .join('__');
      if (Buffer.byteLength(ownerRepo) > 255) throw new Error('history repository component too long');
      const name = new Date(run.finished).toISOString() + '-' + component(run.label, LABEL) + '.md';
      if (!DIGEST.test(name)) throw new Error('invalid history digest filename');
      const contents = buildDigest(run, await this.events(run), this.options.secrets());
      const repository = join(this.root, ownerRepo);
      const issue = join(repository, String(run.issue));
      for (const dir of [this.root, repository, issue]) await privateDir(dir);
      temporary = join(issue, '.digest-' + randomUUID());
      await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
      await rename(temporary, join(issue, name));
      temporary = undefined;
    } catch {
      this.options.logger.error('could not write run history digest');
    } finally {
      if (temporary)
        await rm(temporary, { force: true }).catch(() =>
          this.options.logger.error('could not clean up temporary run history digest'),
        );
    }
  }

  async prune(now: number, days: number): Promise<void> {
    if (!days || this.pruning || (this.lastPrune !== undefined && now - this.lastPrune < HOUR)) return;
    this.lastPrune = now;
    this.pruning = true;
    try {
      if (!(await isPrivateDir(this.root))) return;
      const cutoff = now - days * DAY;
      const repositoryPattern = /^[A-Za-z0-9._%-]+__[A-Za-z0-9._%-]+$/;
      for (const repository of await readdir(this.root, { withFileTypes: true })) {
        if (!repository.isDirectory() || !repositoryPattern.test(repository.name)) continue;
        const repoPath = join(this.root, repository.name);
        if (!(await isPrivateDir(repoPath))) continue;
        for (const issue of await readdir(repoPath, { withFileTypes: true })) {
          if (!issue.isDirectory() || !/^[1-9]\d*$/.test(issue.name)) continue;
          const issuePath = join(repoPath, issue.name);
          if (!(await isPrivateDir(issuePath))) continue;
          for (const file of await readdir(issuePath, { withFileTypes: true })) {
            if (!file.isFile()) continue;
            const stamp = DIGEST.exec(file.name)?.[1];
            if (stamp && Date.parse(stamp) < cutoff) await rm(join(issuePath, file.name), { force: true });
          }
        }
      }
    } catch {
      this.options.logger.error('could not prune run history');
    } finally {
      this.pruning = false;
    }
  }
}
