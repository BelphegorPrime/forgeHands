import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { type Decoder, decodeIssue, decodeRecord } from '../utils/decoder.ts';
import { redact } from '../utils/redact.ts';
import { collectTicketSnapshot, type TicketSnapshotSource } from './ticket-snapshot.ts';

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
  outcome?: string;
  conversationId?: string;
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : undefined;
};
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

const decodeHistoryTextPart: Decoder<string> = (value) => {
  const part = decodeRecord(value);
  if (!part.ok) return part;
  if (part.value.type !== 'text') return decodeIssue('unexpected_value', ['type']);
  const text = part.value.text;
  return typeof text === 'string' ? { ok: true, value: text } : decodeIssue('invalid_type', ['text']);
};

function textParts(content: unknown): string[] {
  return Array.isArray(content)
    ? content.flatMap((value: unknown) => {
        const part = decodeHistoryTextPart(value);
        return part.ok ? [part.value] : [];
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
  const conversation = (value: string): string => (/^[A-Za-z0-9-]{1,64}$/.test(value) ? value : short(value));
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
        ...(run.outcome === undefined ? [] : [`Outcome: ${short(run.outcome)}`]),
        // A conversation ID is an identifier, not a secret: the generic long-token rule would hide it, so a plain ID stays readable.
        ...(run.conversationId === undefined ? [] : [`Conversation: ${conversation(run.conversationId)}`]),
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
const STABLE_DIGEST = /^conversation-[a-f0-9]{64}\.md$/;
const LEGACY_DIGEST = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)-[A-Za-z0-9._:-]+\.md$/;

export function historyRoot(jobsFile: string): string {
  return join(dirname(jobsFile), 'history');
}

interface HistoryOptions {
  jobsFile: string;
  api: (method: string, path: string, body: undefined, repository: string) => Promise<Response>;
  logger: { error: (message: string) => void };
  secrets: () => string[];
  ticketSource?: () => TicketSnapshotSource | undefined;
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

export function historyRepositoryDir(repository: string): string {
  const parts = repository.split('/');
  if (parts.length < 2) throw new Error('invalid history repository');
  // Forges match repository names without regard to case, so one repository gets one directory whatever casing a webhook or the config used.
  // Escape underscore runs and boundary underscores so two repository paths cannot share a bucket.
  const ownerRepo = parts
    .map((part) =>
      component(part.toLowerCase(), COMPONENT).replace(/^_+|_+$|__+/g, (match) => '%5F'.repeat(match.length)),
    )
    .join('__');
  if (Buffer.byteLength(ownerRepo) > 255) throw new Error('history repository component too long');
  return ownerRepo;
}

async function digestFinished(path: string, ticket = false): Promise<number> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ELOOP') return undefined;
      throw error;
    },
  );
  if (!file) return NaN;
  try {
    const bytes = Buffer.alloc(2048);
    const { bytesRead } = await file.read(bytes);
    const head = bytes.subarray(0, bytesRead).toString('utf8');
    const date = ticket ? /^\{"version":1,"captured_at":"([^"]+)"/.exec(head) : /^    Finished: (\S+)$/m.exec(head);
    return Date.parse(date?.[1] ?? '');
  } finally {
    await file.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

const WORKSPACE_DIGESTS = 20;

// The workspace copy holds only the most recent digests; an entry whose stamp cannot be read sorts oldest.
async function newestDigests(source: string): Promise<string[]> {
  const names = await readdir(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  });
  const dated: { name: string; finished: number }[] = [];
  for (const name of names) {
    if (!STABLE_DIGEST.test(name) && !LEGACY_DIGEST.test(name)) continue;
    const path = join(source, name);
    const info = await lstat(path).catch(() => undefined);
    // A symlink in the store must not be followed out of it, so only plain files are candidates.
    if (!info?.isFile()) continue;
    dated.push({ name, finished: await digestFinished(path) });
  }
  const stamp = (value: number): number => (Number.isFinite(value) ? value : -Infinity);
  dated.sort((a, b) => {
    const left = stamp(a.finished);
    const right = stamp(b.finished);
    return left === right ? a.name.localeCompare(b.name) : left < right ? 1 : -1;
  });
  return dated.slice(0, WORKSPACE_DIGESTS).map((digest) => digest.name);
}

async function copyPlainFile(from: string, to: string): Promise<boolean> {
  const info = await lstat(from).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info?.isFile()) return false;
  await copyFile(from, to);
  return true;
}

export class RunHistory {
  readonly root: string;
  private readonly options: HistoryOptions;
  private lastPrune?: number;
  private pruning = false;
  private readonly snapshots = new Set<string>();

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
          '/events/search?limit=100&sort_order=TIMESTAMP' +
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

  // Put the terminal metadata on disk before the scheduler forgets the conversation, but never block it on API enrichment.
  // The promise pair lets callers await local durability and lets tests also observe completion of the background work.
  capture(
    run: RunHistorySnapshot,
    options: { metadataOnly?: boolean; outcome?: Promise<string | undefined> } = {},
  ): { stored: Promise<void>; complete: Promise<void> } {
    const install = this.installMetadata(run).catch(() => {
      this.options.logger.error('could not write run history digest');
      return undefined;
    });
    const complete = install
      .then(async (path) => {
        if (!path) return;
        const [events, outcome] = await Promise.all([options.metadataOnly ? [] : this.events(run), options.outcome]);
        if (!events.length && !outcome) return;
        const temp = join(dirname(path), '.digest-' + randomUUID());
        try {
          await writeFile(
            temp,
            buildDigest({ ...run, outcome: outcome ?? run.outcome }, events, this.options.secrets()),
            {
              flag: 'wx',
              mode: 0o600,
              flush: true,
            },
          );
          await rename(temp, path);
          await syncDirectory(dirname(path));
        } finally {
          await rm(temp, { force: true });
        }
      })
      .catch(() => this.options.logger.error('could not enrich run history digest'));
    const snapshot = install
      .then(async (path) => {
        const source = this.options.ticketSource?.();
        if (!path || !source) return;
        const dir = dirname(path);
        if (this.snapshots.has(dir) || this.snapshots.size >= 4) return;
        this.snapshots.add(dir);
        const temp = join(dir, '.ticket-' + randomUUID());
        try {
          const record = await collectTicketSnapshot(
            source,
            run.repository,
            run.issue,
            run.finished,
            this.options.secrets(),
          );
          if (!record) return;
          await writeFile(temp, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600, flush: true });
          await rename(temp, join(dir, 'ticket.json'));
          await syncDirectory(dir);
        } finally {
          this.snapshots.delete(dir);
          await rm(temp, { force: true });
        }
      })
      .catch(() => this.options.logger.error('could not write ticket history snapshot'));
    return { stored: install.then(() => undefined), complete: Promise.all([complete, snapshot]).then(() => undefined) };
  }

  private async installMetadata(run: RunHistorySnapshot): Promise<string | undefined> {
    if (!run.conversationId?.trim()) return undefined;
    if (!Number.isSafeInteger(run.issue) || run.issue < 1 || iso(run.finished) === 'unknown')
      throw new Error('invalid run history destination');
    const ownerRepo = historyRepositoryDir(run.repository);
    const repository = join(this.root, ownerRepo);
    const issue = join(repository, String(run.issue));
    for (const dir of [this.root, repository, issue]) await privateDir(dir);
    const identity = createHash('sha256').update(run.conversationId).digest('hex');
    const path = join(issue, 'conversation-' + identity + '.md');
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) return undefined;
    const temp = join(issue, '.digest-' + randomUUID());
    try {
      await writeFile(temp, buildDigest(run, [], this.options.secrets()), { flag: 'wx', mode: 0o600, flush: true });
      // A hard link is an atomic, no-overwrite claim. Only the winner enriches it, even with concurrent captures or processes.
      try {
        await link(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
        throw error;
      }
      await syncDirectory(issue);
      return path;
    } finally {
      await rm(temp, { force: true });
    }
  }

  // A workspace copy is a convenience for the agent, so it is rebuilt beside the live directory and swapped in whole.
  async publish(target: { workspaceRoot: string; repository: string; issue: number; root?: number }): Promise<void> {
    const { workspaceRoot, repository, issue } = target;
    const rootIssue = target.root;
    if (
      !Number.isSafeInteger(issue) ||
      issue < 1 ||
      (rootIssue !== undefined && (!Number.isSafeInteger(rootIssue) || rootIssue < 1))
    )
      throw new Error('invalid history target');
    const historyDirectory = historyRepositoryDir(repository);
    const source = join(this.root, historyDirectory);
    const destination = join(workspaceRoot, '.forgehands', 'history', historyDirectory, String(issue));
    const temp = join(dirname(destination), `${issue}.tmp-${randomUUID()}`);
    try {
      await mkdir(temp, { recursive: true });
      const issueSource = join(source, String(issue));
      for (const name of await newestDigests(issueSource)) await copyFile(join(issueSource, name), join(temp, name));
      await copyPlainFile(join(issueSource, 'ticket.json'), join(temp, 'ticket.json'));
      if (rootIssue !== undefined && rootIssue !== issue) {
        const rootSource = join(source, String(rootIssue));
        const rootDestination = join(temp, 'root');
        await mkdir(rootDestination, { recursive: true });
        for (const name of await newestDigests(rootSource))
          await copyFile(join(rootSource, name), join(rootDestination, name));
        await copyPlainFile(join(rootSource, 'ticket.json'), join(rootDestination, 'ticket.json'));
      }
      const previous = join(dirname(destination), `${issue}.old-${randomUUID()}`);
      const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (existing) await rename(destination, previous);
      await rename(temp, destination);
      if (existing) await rm(previous, { recursive: true, force: true });
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  }

  async prune(now: number, days: number): Promise<void> {
    if (!days || this.pruning || (this.lastPrune !== undefined && now - this.lastPrune < HOUR)) return;
    this.lastPrune = now;
    this.pruning = true;
    try {
      if (!(await isPrivateDir(this.root))) return;
      const cutoff = now - days * DAY;
      const repositoryPattern = /^[A-Za-z0-9._%-]+(?:__[A-Za-z0-9._%-]+)+$/;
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
            const path = join(issuePath, file.name);
            const legacy = LEGACY_DIGEST.exec(file.name)?.[1];
            const finished = legacy
              ? Date.parse(legacy)
              : STABLE_DIGEST.test(file.name) || file.name === 'ticket.json'
                ? await digestFinished(path, file.name === 'ticket.json')
                : NaN;
            if (finished < cutoff) await rm(path, { force: true });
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
