import { createHash } from 'node:crypto';
import { isDry } from '../dry.ts';
import { metrics } from '../metrics.ts';
import { mentionOf } from '../notify/index.ts';
import type { Facts } from '../notify/texts.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Logger } from '../types.ts';
import { type Decoder, decodeIssue } from '../utils/decoder.ts';
import { ticketKey } from '../utils/keys.ts';
import { closesFence, type FenceMark, openingFence } from '../utils/markdown-fence.ts';
import { agentBranch, pullBranch } from './bot.ts';
import { splitDepth } from './root-age.ts';

// The ticket pre-flight (TICKET_PREFLIGHT, on by default): a broken worker ticket starts no run. The rules are checks of the ticket's text and
// one read of the repository. The comment names the rule; the README says what each one means.
//   1. every path named in Steps is listed in Files;
//   2. Acceptance has a fenced block that holds a command;
//   3. that command is not a placeholder and its quotes close (a static check: running it on the default branch needs a checkout, which
//      ForgeHands does not have, so it is not done here);
//   4. the files listed in Files exist on the default branch, unless the ticket says it creates them (a line says "new", or Steps has a
//      creating verb, or one listed file exists). Only when none of them exists and nothing says they are created is the ticket broken;
//   7. the size budget of the planner: Files lists at most TICKET_SIZE_FILES files and Steps has at most TICKET_SIZE_STEPS steps (3 and 6 by
//      default). A bigger ticket is too big for one run. It always rejects (like the scope rules) and goes back to the planner, or to the human
//      when it already is a slice of a split that reached SPLIT_DEPTH.
// Rules 2, 3 and the strict form of rule 4 reject when TICKET_PREFLIGHT_BLOCK lists them (default 2,3). Rules 1, 5 and 6 are scope findings and
// always reject: they name a file or a section the worker's scope needs, so no configuration can wave them through. The other findings are
// advisory: they never reject, and their notes go into the worker's prompt. The weaker form of rule 4 (a listed file is missing, but another
// listed file exists or Steps say that files are created) is advisory only.
// A scope rejection gets ESCALATE_LABEL (ai:escalate) and never the planner or BLOCKED_LABEL; a legacy rejection keeps its routing.
// A scope rejection names every finding in source order; a mixed one caps only its legacy findings. Above 6000 characters it is posted in
// numbered parts, each with the closing sentence, so nothing is cut.
// Headings are read: Steps, Files (or "Exact files", the heading of WAIT_FOR_SAME_FILES) and Acceptance. A forge that cannot read files
// makes rule 4 unknown, and unknown counts as no violation.
// The pre-flight is skipped for a ticket that was worked on before (an issue run in the ledger) or whose pull request branch (ai/issue-<n>)
// is open: such a ticket was workable once, and its rounds follow their own rules. A skipped ticket is never closed or sent back, so the
// pre-flight never closes a pull request.

export interface Violation {
  rule: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  scope?: true;
  /** A finding that always rejects, whatever TICKET_PREFLIGHT_BLOCK says, and is not a scope rule (rule 7). */
  always?: true;
  line?: number;
  source?: string;
  /** The line of the rejection comment. */
  text: string;
  /** The fact the worker's prompt carries when the finding does not reject the ticket. */
  note: string;
  /** Whether TICKET_PREFLIGHT_BLOCK may make this finding reject the ticket. The weaker form of rule 4 is not blockable. */
  blockable: boolean;
}

/** The findings that reject a ticket: a scope or an always finding, any other rule when TICKET_PREFLIGHT_BLOCK lists it. The rest are advisory. */
export function splitViolations(
  violations: Violation[],
  block: readonly number[],
): { blocking: Violation[]; advisory: Violation[] } {
  const blocking = violations.filter(
    (violation) =>
      violation.scope === true || violation.always === true || (violation.blockable && block.includes(violation.rule)),
  );
  return { blocking, advisory: violations.filter((violation) => !blocking.includes(violation)) };
}

/** The first words of the comment that rejects a ticket. */
export const PREFLIGHT_REJECTION = 'ForgeHands: the ticket breaks the pre-flight';

/** The label a scope rejection gets: the ticket needs a broader or clearer scope before any worker may start. */
export const ESCALATE_LABEL = 'ai:escalate';

/** Whether a path exists on the default branch: true, false, or null when the forge cannot say. */
export type Exists = (path: string) => Promise<boolean | null>;

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
// A path: optional ./, slash-separated names, an extension that starts with a letter (so `1.5` or `v0.9.7` are no paths). Globs (`*`)
// and folders do not match, so they are not checked.
const PATH = /^(?:\.\/)?[\w@+.-]+(?:\/[\w@+.-]+)*\.[A-Za-z][A-Za-z0-9]*$/;
const PLACEHOLDER = /^(?:\.\.\.|…|<[^>]*>|todo|tbd|command|your command here)$/i;
// A name in Steps counts as a file only when its extension is a file type of a repository. `import.meta.url`, `process.env.X` or `Array.isArray`
// end in no such extension, so they are code, not paths.
const FILE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'md',
  'mdx',
  'txt',
  'py',
  'go',
  'rs',
  'rb',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'ps1',
  'sql',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'xml',
  'proto',
  'graphql',
  'gql',
  'lock',
  'ini',
  'cfg',
  'conf',
  'tf',
  'hcl',
  'vue',
  'svelte',
  'lua',
  'ex',
  'exs',
  'hs',
  'scala',
  'dart',
  'zig',
  'nix',
  'gradle',
  'properties',
  'csv',
  'tsv',
  'svg',
  'png',
  'jpg',
  'gif',
  'pem',
  'mk',
  'cmake',
]);
// Words that say a file is created: "Create `x`", "add the file", "a new module", "emit", "write", "generate".
const CREATES =
  /\b(create|creates|created|creating|add|adds|added|adding|new|emit|emits|emitted|emitting|write|writes|written|writing|generate|generates|generated|generating|introduce|introduces|introduced|scaffold|scaffolds)\b/i;
// The first segment of a URL-like path (forge.example/owner/repo): a host, not a folder.
const HOST = /\.(com|org|net|io|dev|codes|local|example|app|de|eu)$/i;
// The size budget of a worker's ticket (rule 7): at most this many files in Files and this many steps in Steps. The defaults come from the planner
// skill (stacks/openhands/skills/planning-tickets/SKILL.md); the operator sets the real ones (TICKET_SIZE_FILES, TICKET_SIZE_STEPS). The change size
// in lines is not in the ticket text, so it is not checked.
export const DEFAULT_SIZE_FILES = 3;
export const DEFAULT_SIZE_STEPS = 6;
export interface SizeBudget {
  files: number;
  steps: number;
}
const DEFAULT_BUDGET: SizeBudget = { files: DEFAULT_SIZE_FILES, steps: DEFAULT_SIZE_STEPS };
// One visible extension of a worker run's iteration limit: the run that follows the first iteration-limit end gets this many times its limit.
export const ITERATION_EXTENSION = 2;
// The most legacy violations a rejection comment names; the rest is counted ("and N more"). Scope findings are never capped.
const LIST_LIMIT = 6;
// The longest rejection comment a forge accepts, counting its prefix, part number and closing sentence.
const COMMENT_LIMIT = 6000;
// Pull requests read per page, and the pages read when a ticket's pull request is looked for.
const PULL_PAGE = 50;
const PULL_PAGES = 5;

// A scope finding shows its source line, so the worker can find the text that named the missing file. Rule 5 has no line when Files is absent.
function scopeFindingLine(violation: Violation): string {
  const head = '- rule ' + violation.rule + ': ';
  if (violation.line === undefined) return head + violation.text;
  return head + 'line ' + violation.line + ': ' + violation.text.replace(/^line \d+: /, '');
}

// Every scope finding, grouped by rule and in source order within each rule. A rejection never hides one behind the six-entry cap.
function scopeFindingLines(violations: Violation[]): string[] {
  const order: number[] = [];
  const byRule = new Map<number, Violation[]>();
  for (const violation of violations) {
    if (violation.scope !== true) continue;
    const list = byRule.get(violation.rule);
    if (list) list.push(violation);
    else {
      byRule.set(violation.rule, [violation]);
      order.push(violation.rule);
    }
  }
  return order.flatMap((rule) =>
    (byRule.get(rule) as Violation[])
      .slice()
      .sort((a, b) => (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER))
      .map(scopeFindingLine),
  );
}

// The legacy part of a rejection keeps the old six-entry cap; the scope findings above are not counted in it. An always finding (the size
// budget, rule 7) is named first and never capped: it is the reason the ticket is too big, so it must not be cut off by the other rules.
function legacyFindingLines(violations: Violation[]): string[] {
  const always = violations
    .filter((violation) => violation.scope !== true && violation.always === true)
    .map((violation) => '- rule ' + violation.rule + ': ' + violation.text);
  const legacy = violations.filter((violation) => violation.scope !== true && violation.always !== true);
  const shown = legacy.slice(0, LIST_LIMIT).map((violation) => '- rule ' + violation.rule + ': ' + violation.text);
  if (legacy.length > LIST_LIMIT) shown.push('- and ' + (legacy.length - LIST_LIMIT) + ' more');
  return [...always, ...shown];
}

// One part of a scope rejection: the header keeps PREFLIGHT_REJECTION and adds the part number the reader needs.
function partHeader(part: number, total: number): string {
  return PREFLIGHT_REJECTION + ' (part ' + part + '/' + total + '), so no worker starts on it:\n';
}

// Packs whole findings into parts of at most COMMENT_LIMIT characters; a finding longer than a part is split so no text is lost.
function packParts(lines: string[], total: number, closing: string): string[] {
  const parts: string[] = [];
  const queue = [...lines];
  while (queue.length) {
    const header = partHeader(parts.length + 1, total);
    const room = COMMENT_LIMIT - header.length - closing.length;
    if (room <= 0) throw new Error('the pre-flight comment header leaves no room for a finding');
    let content = '';
    while (queue.length) {
      const line = queue[0];
      const candidate = content ? content + '\n' + line : line;
      if (candidate.length <= room) {
        content = candidate;
        queue.shift();
      } else if (content) {
        break;
      } else {
        content = line.slice(0, room);
        const rest = line.slice(room);
        if (rest) queue[0] = rest;
        else queue.shift();
        break;
      }
    }
    parts.push(header + content + closing);
  }
  return parts;
}

// A scope rejection stays one comment when it fits; otherwise every part is numbered, so a reader can see that nothing was cut.
function scopeComments(lines: string[], closing: string): string[] {
  const single = PREFLIGHT_REJECTION + ', so no worker starts on it:\n' + lines.join('\n') + closing;
  if (single.length <= COMMENT_LIMIT) return [single];
  let total = 2;
  let parts: string[] = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    parts = packParts(lines, total, closing);
    if (parts.length === total) break;
    total = Math.max(2, parts.length);
  }
  return parts;
}

interface Heading {
  index: number;
  level: number;
  title: string;
}

// The headings of the body, skipping those inside a fenced code block (a "# comment" in a shell block is not a heading).
function headingsOf(lines: string[]): Heading[] {
  const found: Heading[] = [];
  let fence: FenceMark | null = null;
  lines.forEach((line, index) => {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      return;
    }
    const opening = openingFence(line);
    if (opening) {
      fence = opening;
      return;
    }
    const heading = HEADING.exec(line);
    if (heading)
      found.push({ index, level: heading[1].length, title: heading[2].replace(/:$/, '').trim().toLowerCase() });
  });
  return found;
}

// The lines under every heading whose title matches, down to the next heading of the same or a higher level. `found` tells a missing
// section from an empty one.
function section(
  lines: string[],
  headings: Heading[],
  title: RegExp,
): { found: boolean; lines: string[]; indexes: number[] } {
  const out: { found: boolean; lines: string[]; indexes: number[] } = { found: false, lines: [], indexes: [] };
  headings.forEach((heading, i) => {
    if (!title.test(heading.title)) return;
    const next = headings.slice(i + 1).find((other) => other.level <= heading.level);
    out.found = true;
    for (let index = heading.index + 1; index < (next ? next.index : lines.length); index++) {
      out.lines.push(lines[index]);
      out.indexes.push(index);
    }
  });
  return out;
}

// The bodies of the closed fenced blocks of these lines (an unclosed block is not one).
function fencedBlocks(lines: string[]): string[] {
  const blocks: string[] = [];
  let open: { fence: FenceMark; text: string[] } | null = null;
  for (const line of lines) {
    if (open === null) {
      const opening = openingFence(line);
      if (opening) open = { fence: opening, text: [] };
      continue;
    }
    if (closesFence(line, open.fence)) {
      blocks.push(open.text.join('\n'));
      open = null;
    } else open.text.push(line);
  }
  return blocks;
}

// A path as the path it names: without a leading "./", and without a line number after it.
function addPath(found: Set<string>, token: string): void {
  const path = token.trim().replace(/:\d+$/, '').replace(/^\.\//, '');
  if (PATH.test(path)) found.add(path);
}

// The paths a text names: the code spans that are paths, and bare words with a slash (a bare word without one is not taken: "e.g." is no path).
function pathsIn(text: string): string[] {
  const found = new Set<string>();
  for (const span of text.matchAll(/`([^`\n]+)`/g)) addPath(found, span[1]);
  for (const word of text.replace(/`[^`\n]*`/g, ' ').split(/[\s,;()<>"'|]+/)) {
    if (word.includes('/')) addPath(found, word.replace(/[.:]+$/, ''));
  }
  return [...found];
}

// One token of Steps as the file it names, or null when it is code, a URL, a version, a glob or a prose word. A file name needs a file extension
// of FILE_EXTENSIONS; a bare name (no slash) also needs a stem that is all lower case or all capitals (README, Makefile), so "Node.js" is prose.
// A version number in the name (users-3.1.yaml) is no file name. `fenced` tokens count only with a slash.
function stepPath(token: string, fenced: boolean): string | null {
  let path = token.trim().replace(/:\d+$/, '').replace(/\.+$/, '').replace(/^\.\//, '');
  if (!path || (fenced && !path.includes('/'))) return null;
  if (path.includes('://') || /^www\./i.test(path) || /[\s()=[\]{}<>*"'`$,;|&]/.test(path)) return null;
  if (!PATH.test(path)) return null;
  const segments = path.split('/');
  const base = segments[segments.length - 1];
  const dot = base.lastIndexOf('.');
  const extension = base.slice(dot + 1).toLowerCase();
  const stem = base.slice(0, dot);
  if (!FILE_EXTENSIONS.has(extension) || /\d+\.\d+/.test(base)) return null;
  if (segments.length > 1 && HOST.test(segments[0])) return null;
  if (segments.length === 1 && !/^[a-z0-9_.@+-]+$/.test(stem) && !/^[A-Z0-9_.@+-]+$/.test(stem)) return null;
  return path;
}

function escapeSourceLine(source: string): string {
  return source.replace(/[\p{Cc}\u2028\u2029]/gu, '').replaceAll('`', '\\`');
}

function relativeModuleReference(specifier: string): string | null {
  if (!/^(?:\.\/|\.\.\/)[\w@+.-]+(?:\/[\w@+.-]+)*$/.test(specifier)) return null;
  if (specifier.includes('://') || /[\s()=[\]{}<>*"'`$,;|&]/.test(specifier)) return null;
  const segments = specifier.split('/');
  const base = segments[segments.length - 1];
  if (/\d+\.\d+/.test(base)) return null;
  return specifier;
}

// Interfaces commonly names fenced code, so both fenced and unfenced lines are candidates. In a fence, a file path needs a slash;
// an explicit relative module reference is accepted there too because its quotes identify it as a specifier.
function interfaceCandidates(lines: string[], indexes: number[]): { path: string; line: number; source: string }[] {
  const found: { path: string; line: number; source: string }[] = [];
  let fence: FenceMark | null = null;
  for (const index of [...new Set(indexes)].sort((a, b) => a - b)) {
    const source = lines[index];
    const opening = openingFence(source);
    const candidates = new Map<string, { path: string; at: number }>();
    const add = (candidate: string | null, at: number) => {
      if (!candidate) return;
      const key = candidate.replace(/^(?:\.\/|\.\.\/)+/, '');
      const previous = candidates.get(key);
      if (!previous || at < previous.at) candidates.set(key, { path: candidate, at });
    };
    const addPathCandidate = (candidate: string | null, at: number) => {
      if (!candidate) return;
      const moduleSpecifier =
        /(?:\bimport\s+[^'"`]*?\bfrom\s*|\bexport\s+[^'"`]*?\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"`])[^'"`]*$/.test(
          source.slice(0, at),
        );
      const anglePlaceholder = source.slice(0, at).trimEnd().endsWith('<');
      const barePackage = candidate.startsWith('@') && !candidate.startsWith('./') && !candidate.startsWith('../');
      if (moduleSpecifier || anglePlaceholder || barePackage) return;
      add(candidate, at);
    };

    for (const match of source.matchAll(
      /\b(?:import\s+[^'\"`]*?\bfrom\s*|export\s+[^'\"`]*?\bfrom\s*|import\s+(?=['"`])\s*|import\s*\(\s*|require\s*\(\s*)(['\"`])((?:\.\/|\.\.\/)[^\s'\"`]+)\1/g,
    )) {
      add(relativeModuleReference(match[2]), match.index);
    }
    for (const match of source.matchAll(/`((?:\.\/|\.\.\/)[^\s`]+)`/g)) {
      add(relativeModuleReference(match[1]), match.index);
    }

    if (fence !== null) {
      if (closesFence(source, fence)) {
        fence = null;
        continue;
      }
      for (const token of source.matchAll(/[^\s,;()<>\"'|`]+/g)) {
        const original = token[0].replace(/[.:]+$/, '');
        if (!original.includes('/')) continue;
        const path = stepPath(original, false);
        if (path) addPathCandidate(relativeModuleReference(original) ?? path, token.index);
      }
    } else if (opening) {
      fence = opening;
      continue;
    } else {
      const spans = [...source.matchAll(/`([^`\n]+)`/g)];
      const bare = source.replace(/`[^`\n]*`/g, (span) => ' '.repeat(span.length));
      for (const span of spans) addPathCandidate(stepPath(span[1], false), span.index);
      for (const word of bare.matchAll(/[^\s,;()<>"'|]+/g)) addPathCandidate(stepPath(word[0], false), word.index);
    }

    for (const { path, at } of [...candidates.values()].sort((a, b) => a.at - b.at)) {
      found.push({ path, line: index + 1, source });
    }
  }
  return found;
}

// Keep each body's line once even when nested Steps headings cover the same line.
function stepPaths(lines: string[], indexes: number[]): { path: string; line: number; source: string }[] {
  const found: { path: string; line: number; source: string }[] = [];
  let fence: FenceMark | null = null;
  for (const index of [...new Set(indexes)].sort((a, b) => a - b)) {
    const source = lines[index];
    const opening = openingFence(source);
    let paths: (string | null)[];
    if (fence !== null) {
      if (closesFence(source, fence)) {
        fence = null;
        continue;
      }
      paths = source.split(/[\s,;()<>"'|`]+/).map((token) => stepPath(token, true));
    } else if (opening) {
      fence = opening;
      continue;
    } else {
      const spans = [...source.matchAll(/`([^`\n]+)`/g)];
      const bare = source.replace(/`[^`\n]*`/g, (span) => ' '.repeat(span.length));
      // Mask rather than remove spans so the two token streams keep their relative positions.
      paths = [
        ...spans.map((span) => ({ index: span.index, token: span[1] })),
        ...Array.from(bare.matchAll(/[^\s,;()<>"'|]+/g), (word) => ({ index: word.index, token: word[0] })),
      ]
        .sort((a, b) => a.index - b.index)
        .map(({ token }) => stepPath(token, false));
    }
    for (const path of new Set(paths)) if (path) found.push({ path, line: index + 1, source });
  }
  return found;
}

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

// The files of the Files section, each with whether its line says "new".
function filesOf(lines: string[]): Map<string, boolean> {
  const files = new Map<string, boolean>();
  for (const line of lines) {
    for (const path of pathsIn(line)) files.set(path, (files.get(path) ?? false) || /\bnew\b/i.test(line));
  }
  return files;
}

// Quote characters that are never closed. A shell quote can run over lines, so the whole command is read at once; a backslash escapes
// the next character outside single quotes.
function hasOpenQuote(text: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === '\\') {
      i++;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
  }
  return quote !== null;
}

// Why a fenced block is not a command that can run (rule 3), or null. Comment lines of a shell block are not part of the command.
function commandProblem(block: string): string | null {
  const command = block
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .trim();
  if (!command) return 'has only comments, no command';
  if (PLACEHOLDER.test(command)) return 'is a placeholder, not a command';
  if (hasOpenQuote(command)) return 'has a quote that is never closed, so it cannot run';
  return null;
}

const filesHeading = /^(files|exact files|file list)$/;
// The steps of a Steps section: its numbered items, or its bullets when it has no numbered item.
function countSteps(lines: string[]): number {
  const numbered = lines.filter((line) => /^\s{0,3}\d+[.)]\s+\S/.test(line)).length;
  if (numbered) return numbered;
  return lines.filter((line) => /^\s{0,3}[-*+]\s+\S/.test(line)).length;
}
const decodeTicketSections: Decoder<{
  lines: string[];
  headings: Heading[];
  steps: ReturnType<typeof section>;
  files: ReturnType<typeof filesOf>;
  acceptance: ReturnType<typeof section>;
}> = (text) => {
  if (typeof text !== 'string') return decodeIssue('invalid_type');
  const lines = text.split(/\r?\n/);
  const headings = headingsOf(lines);
  return {
    ok: true,
    value: {
      lines,
      headings,
      steps: section(lines, headings, /^steps?$/),
      files: filesOf(section(lines, headings, filesHeading).lines),
      acceptance: section(lines, headings, /^acceptance\b/),
    },
  };
};

// The violated rules of a ticket body, in rule order; none when the ticket passes. `exists` answers rule 4 (absent: rule 4 is not checked).
export async function ticketViolations(
  body: string,
  exists?: Exists,
  budget: SizeBudget = DEFAULT_BUDGET,
): Promise<Violation[]> {
  const decoded = decodeTicketSections(String(body || ''));
  if (!decoded.ok) throw new TypeError('invalid normalized ticket body');
  const { lines, headings, steps, files, acceptance } = decoded.value;
  const violations: Violation[] = [];

  if (steps.found) {
    // A name is listed if Files has it, a listed file has its basename, or a listed file ends with the named path.
    const listed = [...files.keys()];
    const names = new Set(listed.map(baseName));
    for (const { path, line, source } of stepPaths(lines, steps.indexes)) {
      if (files.has(path) || (path.includes('/') ? listed.some((item) => item.endsWith('/' + path)) : names.has(path)))
        continue;
      const escaped = escapeSourceLine(source);
      violations.push({
        rule: 1,
        scope: true,
        blockable: true,
        line,
        source,
        text: 'line ' + line + ': `' + path + '` is named in Steps but not listed in Files: ' + escaped,
        note: 'the Steps name `' + path + '`, which the Files list does not contain',
      });
    }
  }

  const interfaces = section(lines, headings, /^interfaces?$/);
  if (interfaces.found) {
    const listed = [...files.keys()];
    const names = new Set(listed.map(baseName));
    const stripLeadingRelative = (path: string) => path.replace(/^(?:\.\/|\.\.\/)+/, '');
    const withoutExtension = (path: string) => {
      const slash = path.lastIndexOf('/');
      const dot = path.lastIndexOf('.');
      return dot > slash ? path.slice(0, dot) : path;
    };
    const isListedInterfaceCandidate = (path: string, moduleReference: boolean) => {
      if (files.has(path)) return true;
      if (path.includes('/') ? listed.some((item) => item.endsWith('/' + path)) : names.has(path)) return true;

      const normalized = stripLeadingRelative(path);
      const hasExtension = withoutExtension(normalized) !== normalized;
      const extensionless = withoutExtension(normalized);
      return listed.some((item) => {
        const listedWithoutExtension = withoutExtension(item);
        return (
          item === normalized ||
          item.endsWith('/' + normalized) ||
          (moduleReference &&
            !hasExtension &&
            (listedWithoutExtension === extensionless || listedWithoutExtension.endsWith('/' + extensionless)))
        );
      });
    };
    for (const { path, line, source } of interfaceCandidates(lines, interfaces.indexes)) {
      if (isListedInterfaceCandidate(path, /^(?:\.\/|\.\.\/)/.test(path))) continue;
      violations.push({
        rule: 6,
        scope: true,
        blockable: true,
        line,
        source,
        text:
          'line ' +
          line +
          ': `' +
          path +
          '` is named in Interfaces but not listed in Files: ' +
          escapeSourceLine(source),
        note: 'the Interfaces name `' + path + '`, which the Files list does not contain',
      });
    }
  }

  if (!acceptance.found)
    violations.push({
      rule: 2,
      blockable: true,
      text: 'the ticket has no Acceptance section with a fenced command block',
      note: 'the ticket has no Acceptance section with a fenced command block',
    });
  else {
    const blocks = fencedBlocks(acceptance.lines).filter((block) => block.trim());
    if (!blocks.length)
      violations.push({
        rule: 2,
        blockable: true,
        text: 'the Acceptance section has no fenced command block',
        note: 'the Acceptance section has no fenced command block',
      });
    for (const block of blocks) {
      const problem = commandProblem(block);
      if (problem) {
        violations.push({
          rule: 3,
          blockable: true,
          text: 'the acceptance command ' + problem,
          note: 'the acceptance command ' + problem,
        });
        break;
      }
    }
  }

  // Rule 4 is read when no listed file is marked new. A missing listed file is blockable only when no listed file exists, Steps say nothing about
  // creating files and every answer is known: the ticket cannot be worked at all. Otherwise (one listed file exists, or Steps say that files are
  // created) it is a note: the planner's lists are mixed, and a created file is not always marked new. An unknown answer (null) counts as no
  // violation.
  if (exists && files.size && ![...files.values()].some(Boolean)) {
    const missing: string[] = [];
    let unknown = false;
    let someExists = false;
    for (const path of files.keys()) {
      const here = await exists(path);
      if (here === true) someExists = true;
      else if (here === false) missing.push(path);
      else unknown = true;
    }
    const creates = CREATES.test(steps.lines.join('\n'));
    const advisory = someExists || creates;
    if (advisory || !unknown) {
      for (const path of missing) {
        violations.push({
          rule: 4,
          blockable: !advisory,
          text:
            '`' +
            path +
            '` is listed in Files but does not exist on the default branch (mark it new if the ticket creates it)',
          note: '`' + path + '` is listed in Files but does not exist on the default branch and is not marked new',
        });
      }
    }
  }
  // Rule 7: the size budget. A ticket with no Steps or no Files has nothing to count here (rules 1 and 5 name the gap).
  if (files.size > budget.files)
    violations.push({
      rule: 7,
      always: true,
      blockable: false,
      text: 'the Files list names ' + files.size + ' files, the budget is ' + budget.files,
      note: 'the Files list names ' + files.size + ' files, more than the budget of ' + budget.files,
    });
  const stepCount = steps.found ? countSteps(steps.lines) : 0;
  if (stepCount > budget.steps)
    violations.push({
      rule: 7,
      always: true,
      blockable: false,
      text: 'the Steps have ' + stepCount + ' steps, the budget is ' + budget.steps,
      note: 'the Steps have ' + stepCount + ' steps, more than the budget of ' + budget.steps,
    });
  if (!files.size) {
    const heading = headings.find(({ title }) => filesHeading.test(title));
    const note = 'the ticket does not list any files; add the paths to a Files section';
    if (!heading) {
      violations.push({ rule: 5, scope: true, blockable: true, text: 'Files heading missing', note });
    } else {
      const line = heading.index + 1;
      const source = lines[heading.index];
      violations.push({
        rule: 5,
        scope: true,
        blockable: true,
        line,
        source,
        text: `line ${line}: ${source} lists no file`,
        note,
      });
    }
  }
  return violations;
}

// The revision of a ticket: the hash of its title and body. The same revision is commented once; an edit makes a new one.
// The paths a ticket lists in Files, read the same way as rules 1 and 7.
export function ticketFilePaths(body: string): string[] {
  const decoded = decodeTicketSections(String(body || ''));
  return decoded.ok ? [...decoded.value.files.keys()] : [];
}

// Whether the ticket has a visible target for its one iteration extension: its pull request (ai/issue-<n>) is open and lists one of the Files.
// A failed read counts as no target, so the run is not extended on a guess.
export async function visibleExtensionTarget(
  forge: Forge,
  logger: Logger,
  repository: string,
  number: number,
  body: string,
): Promise<boolean> {
  const listed = new Set(ticketFilePaths(body));
  if (!listed.size) return false;
  const branch = agentBranch(number);
  try {
    for (let page = 1; page <= PULL_PAGES; page++) {
      const pulls = await forge.listPulls(repository, { state: 'open', limit: PULL_PAGE, page });
      const list = Array.isArray(pulls) ? pulls : [];
      const pull = list.find((entry) => pullBranch(entry) === branch);
      if (pull) {
        const changed = await forge.pullFiles(repository, pull.number, PULL_PAGE);
        return Array.isArray(changed) && changed.some((file) => listed.has(file.filename));
      }
      if (list.length < PULL_PAGE) return false;
    }
    return false;
  } catch (error) {
    logger.error(
      repository + '#' + number + ': could not read the pull request for the iteration limit:',
      error.message,
    );
    return false;
  }
}

// What a worker issue run that ended with the iteration limit gets next. `ends` counts the iteration-limit ends of the ticket's runs on the
// worker label, this one included. The first end gets the one extension when a visible target exists; the second end gets the stronger route
// once, when escalate_to exists; every other end goes on as before (the planner or the human). Returns null for that "as before".
export function iterationStep({
  ends,
  visibleTarget,
  escalated,
  hasEscalation,
}: {
  ends: number;
  visibleTarget: boolean;
  escalated: boolean;
  hasEscalation: boolean;
}): 'extend' | 'escalate' | null {
  if (ends === 1) return visibleTarget ? 'extend' : null;
  if (ends === 2 && !escalated && hasEscalation) return 'escalate';
  return null;
}

// The iteration limit a run starts with: its route's limit, doubled once for a run that was extended (see iterationStep).
// `cap` is the limit of the repository's factory profile, which an extension does not lift.
export function iterationLimitOf(
  limit: number,
  job: Pick<Job, 'max_iterations_extended'>,
  cap: number | null = null,
): number {
  const own = job.max_iterations_extended ? limit * ITERATION_EXTENSION : limit;
  return cap === null ? own : Math.min(own, cap);
}

export function ticketRevision(title: string, body: string): string {
  return createHash('sha256')
    .update(title + '\n' + body)
    .digest('hex')
    .slice(0, 16);
}

export interface PreflightDeps {
  config: DirectConfig;
  jobs: JobLedger;
  forge: Forge;
  logger: Logger;
  now: () => number;
  /** Tells the human about a ticket that is handed to him (the dispatcher's notifier). */
  tell: (kind: string, event: ForgeEvent, facts: Partial<Facts>) => void;
}

export class TicketPreflight {
  config: DirectConfig;
  jobs: JobLedger;
  forge: Forge;
  logger: Logger;
  now: () => number;
  tell: PreflightDeps['tell'];
  // The advisory notes of the tickets checked since the start, per ticket ("repo#n", lower case), the last 100 (the status page shows them).
  advisories = new Map<string, { notes: string[]; at: number }>();

  constructor(deps: PreflightDeps) {
    this.config = deps.config;
    this.jobs = deps.jobs;
    this.forge = deps.forge;
    this.logger = deps.logger;
    this.now = deps.now;
    this.tell = deps.tell;
  }

  // Why the pre-flight does not apply to this ticket, or null when it does: a worker run of the ticket finished before (an issue run in the
  // ledger), or its pull request branch ai/issue-<n> is open. When the forge cannot say whether a pull request is open, the ticket is not
  // rejected (the rejection sends it to the planner, whose route closes an open pull request).
  async skipReason(repository: string, number: number): Promise<string | null> {
    const ticket = ticketKey(repository, number) + ':';
    const worked = this.jobs
      .list()
      .some(
        (job) =>
          job.key.startsWith(ticket) &&
          this.config.routes.get(job.label)?.kind === 'issue' &&
          (job.status === 'done' || job.status === 'failed' || job.finished !== undefined),
      );
    if (worked) return 'the ticket was worked on before';
    try {
      if (await this.hasOpenPull(repository, number)) return 'its pull request is open';
    } catch (error) {
      this.logger.error(
        repository + '#' + number + ': could not read the open pull requests, the pre-flight is skipped:',
        (error as Error).message,
      );
      return 'the open pull requests are unknown';
    }
    return null;
  }

  // Is the pull request of branch ai/issue-<n> open? Up to PULL_PAGES pages of PULL_PAGE open pull requests are read.
  async hasOpenPull(repository: string, number: number): Promise<boolean> {
    const branch = agentBranch(number);
    for (let page = 1; page <= PULL_PAGES; page++) {
      const pulls = await this.forge.listPulls(repository, { state: 'open', limit: PULL_PAGE, page });
      const list = Array.isArray(pulls) ? pulls : [];
      if (list.some((pull) => pullBranch(pull) === branch)) return true;
      if (list.length < PULL_PAGE) return false;
    }
    return false;
  }

  // The findings of a ticket. Rule 4 is answered by the forge; a failed read is unknown, and that counts as no violation.
  async violationsOf(event: ForgeEvent): Promise<Violation[]> {
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const read = this.forge.fileExists?.bind(this.forge);
    const ref = event.repository.default_branch || undefined;
    const exists: Exists | undefined =
      read &&
      (async (path) => {
        try {
          return await read(repository, path, ref);
        } catch (error) {
          this.logger.error(
            repository + '#' + number + ': could not read ' + path + ' for the pre-flight, not checked:',
            (error as Error).message,
          );
          return null;
        }
      });
    return ticketViolations(event.issue.body, exists, {
      files: this.config.ticketSizeFiles,
      steps: this.config.ticketSizeSteps,
    });
  }

  // The notes of the findings that do not reject the ticket, for the worker's prompt (startJob). Empty when the pre-flight is off.
  async notesOf(event: ForgeEvent): Promise<string[]> {
    if (!this.config.ticketPreflight) return [];
    return splitViolations(await this.violationsOf(event), this.config.ticketPreflightBlock).advisory.map(
      (violation) => violation.note,
    );
  }

  // Keeps the advisory notes of a ticket for the status page (at most 100 tickets, the oldest go first); a ticket without them is removed.
  noteAdvisories(name: string, advisory: Violation[]): void {
    this.advisories.delete(name);
    if (advisory.length)
      this.advisories.set(name, { notes: advisory.map((violation) => violation.note), at: this.now() });
    while (this.advisories.size > 100) this.advisories.delete(this.advisories.keys().next().value as string);
  }

  // Counts the advisory findings of a ticket, once per rule. They are counted when the ticket is checked, not when its run starts.
  countAdvised(advisory: Violation[]): void {
    for (const rule of new Set(advisory.map((violation) => violation.rule)))
      metrics.inc('forgehands_preflight_total', { result: 'advised', rule: String(rule) });
  }

  // Whether the ticket is a slice of a split that reached SPLIT_DEPTH (the same count as the exhaustion split uses). SPLIT_DEPTH 0 is unlimited,
  // so it is never reached; a failed read counts as not reached, and the ticket then goes back to the planner as before.
  async splitLimitReached(event: ForgeEvent): Promise<boolean> {
    const limit = this.config.splitDepth;
    if (limit <= 0) return false;
    try {
      const depth = await splitDepth(
        this.forge,
        this.jobs,
        event.repository.full_name,
        event.issue.number,
        event.issue.body,
        limit,
        this.logger,
      );
      return depth >= limit;
    } catch (error) {
      this.logger.error(
        event.repository.full_name + '#' + event.issue.number + ': could not count the split depth:',
        (error as Error).message,
      );
      return false;
    }
  }

  // True when the run this event asks for must not start because the ticket breaks a blocking rule (TICKET_PREFLIGHT_BLOCK, or a scope rule,
  // which always blocks). A passing ticket, a ticket with advisory findings only, or TICKET_PREFLIGHT=0: false. A rejected ticket is commented
  // once per revision. A scope rejection gets ESCALATE_LABEL and never the planner or BLOCKED_LABEL; any other rejection keeps its old routing:
  // its trigger label goes and the planner (SPLIT_LABEL) or the human (BLOCKED_LABEL) gets it. In a dry run the once-per-revision mark is not
  // kept, as nothing was written. An ai:escalate event only returns the verdict: the label was already set by the scope rejection, so a replay
  // writes no label.
  async rejects(event: ForgeEvent, label: string): Promise<boolean> {
    if (!this.config.ticketPreflight) return false;
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const found = await this.violationsOf(event);
    const name = ticketKey(repository, number);
    if (!found.length) {
      this.advisories.delete(name);
      metrics.inc('forgehands_preflight_total', { result: 'ok', rule: 'none' });
      return false;
    }
    const { blocking: violations, advisory } = splitViolations(found, this.config.ticketPreflightBlock);
    // A scope finding outranks any legacy one: the ticket needs a clearer scope before the other rules matter.
    const scopeRejection = violations.some((violation) => violation.scope === true);
    this.noteAdvisories(name, advisory);
    // Advisory findings alone never reject, and need no look at the open pull requests.
    if (!violations.length) {
      this.countAdvised(advisory);
      return false;
    }
    const why = await this.skipReason(repository, number);
    if (why) {
      metrics.inc('forgehands_preflight_total', { result: 'skipped', rule: 'none' });
      this.logger.error(
        repository + '#' + number + ': the pre-flight is skipped (' + why + '), the ticket is not checked',
      );
      return false;
    }
    for (const rule of new Set(violations.map((violation) => violation.rule)))
      metrics.inc('forgehands_preflight_total', { result: 'rejected', rule: String(rule) });
    this.countAdvised(advisory);
    // A ticket over the size budget that already is a slice of a split which reached SPLIT_DEPTH is not sent to the planner again.
    const exhausted =
      !scopeRejection && violations.some((violation) => violation.rule === 7) && (await this.splitLimitReached(event));

    const dry = isDry(this.config, repository);
    const key =
      'preflight:' +
      repository.toLowerCase() +
      '#' +
      number +
      ':' +
      ticketRevision(event.issue.title, event.issue.body);
    const fresh = !this.jobs.noted(key);
    const now = this.now();
    const split = exhausted ? null : this.config.splitLabel;
    this.logger.error(
      repository +
        '#' +
        number +
        ': the ticket breaks the pre-flight (' +
        violations.map((v) => 'rule ' + v.rule).join(', ') +
        '), no worker starts',
    );

    if (fresh) {
      const next = scopeRejection
        ? 'The ticket gets the label ' + ESCALATE_LABEL + ' and no worker starts on it.'
        : exhausted
          ? 'It is a slice of a split that reached SPLIT_DEPTH, so the planner does not get it again: it gets the label ' +
            this.config.needsHumanLabel +
            ' and a human has to split or fix it.'
          : split
            ? 'It goes back to the planner (' + split + ') to be written again.'
            : 'A human has to fix the ticket and set its label again.';
      const closing = '\n' + next + ' This comment is written once per revision of the ticket.';
      // A scope rejection is a hand-off to ai:escalate, not to the human of BLOCKED_LABEL, so it carries no mention.
      const mention = scopeRejection || split ? '' : mentionOf(this.config);
      if (scopeRejection) {
        // All parts are tried in this call; the revision is marked after the first one lands, so a replay posts nothing.
        const bodies = scopeComments([...scopeFindingLines(violations), ...legacyFindingLines(violations)], closing);
        let posted = false;
        for (const body of bodies) {
          try {
            await this.forge.addComment(repository, number, body, 'issue');
            if (!dry && !posted) {
              this.jobs.note(key, now);
              posted = true;
            }
          } catch (error) {
            this.logger.error(
              repository + '#' + number + ': could not comment the pre-flight:',
              (error as Error).message,
            );
          }
        }
      } else {
        const rules = legacyFindingLines(violations).join('\n');
        try {
          await this.forge.addComment(
            repository,
            number,
            mention + PREFLIGHT_REJECTION + ', so no worker starts on it:\n' + rules + closing,
            'issue',
          );
          if (!dry) this.jobs.note(key, now);
        } catch (error) {
          this.logger.error(
            repository + '#' + number + ': could not comment the pre-flight:',
            (error as Error).message,
          );
        }
      }
    }

    try {
      if (scopeRejection) {
        // An ai:escalate event replays the rejection of the label this routing already set: touch no label at all.
        if (label !== ESCALATE_LABEL) {
          const labels = await this.forge.labelsOf(repository, number, 'issue');
          const list = labels || [];
          const trigger = list.find((entry) => entry.name === label);
          if (trigger) await this.forge.removeLabel(repository, number, trigger, 'issue');
          if (!list.some((entry) => entry.name === ESCALATE_LABEL)) {
            const target = await this.forge.findOrCreateLabel(repository, ESCALATE_LABEL, '#d93f0b');
            await this.forge.addLabels(repository, number, [target], 'issue');
          }
        }
      } else {
        const labels = await this.forge.labelsOf(repository, number, 'issue');
        const trigger = (labels || []).find((entry) => entry.name === label);
        if (trigger) await this.forge.removeLabel(repository, number, trigger, 'issue');
        const target = split
          ? await this.forge.findOrCreateLabel(repository, split, '#5319e7')
          : await this.forge.findOrCreateLabel(
              repository,
              exhausted ? this.config.needsHumanLabel : this.config.blockedLabel,
              '#b60205',
            );
        await this.forge.addLabels(repository, number, [target], 'issue');
      }
    } catch (error) {
      this.logger.error(
        repository + '#' + number + ': could not route the ticket after the pre-flight:',
        (error as Error).message,
      );
    }

    if (fresh && !scopeRejection && !split) this.tell('blocked', event, { why: 'ticket_preflight' });
    if (fresh && !dry)
      await this.jobs.persist(now).catch((error) => this.logger.error('persist failed:', error.message));
    return true;
  }
}
