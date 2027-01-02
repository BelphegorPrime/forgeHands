// What an AGENTS.md names that the repository no longer has (#1615). Pure text work: the caller asks the forge what exists. The rules are
// narrow on purpose, since a false finding costs a human more than a missed one.

export type SignalKind = 'path' | 'link' | 'script';
export type Signal = {
  kind: SignalKind;
  /** The path from the root of the repository, or the name of the npm script. */
  target: string;
  /** The text in the document, which can differ from the target (`./docs/a.md`, `npm run lint`). */
  written: string;
  /** 1-based line number. */
  line: number;
};

// Plain names only, so a target holds no markup, no mention and no query.
const PATH = /^[\w.-]+(?:\/[\w.-]+)*\/?$/;
const MAX_TARGET = 200;

/** A path below the root without `./` and a trailing slash, or null when it is none (a URL, an absolute path, a pattern, `../`). */
function rootPath(written: string): string | null {
  const path = written.replace(/^(?:\.\/)+/, '');
  if (!path || path.length > MAX_TARGET || !PATH.test(path)) return null;
  const clean = path.replace(/\/$/, '');
  return clean.split('/').some((part) => part === '.' || part === '..') ? null : clean;
}

// `src/a.ts:42` names a line. A bare name such as `config.ts` does not say where the file is, and `owner/repo` or `feat/x` is no path, so a
// path needs a folder and either an extension or a trailing slash.
function spanPath(span: string): string | null {
  const written = span.replace(/:\d+(?:-\d+)?$/, '');
  const path = rootPath(written);
  if (!path || (!written.endsWith('/') && !/\.[A-Za-z0-9]{1,5}$/.test(path))) return null;
  return path.includes('/') ? path : null;
}

// Only commands of the root package: one that changes the folder or names a workspace runs the script of another package.
function scriptsIn(text: string): { target: string; written: string }[] {
  if (/\bcd\s|--prefix|--workspace|\s-w\b|\s-C\b/.test(text)) return [];
  return [...text.matchAll(/\bnpm (?:run(?:-script)? ([\w:.-]*\w)|(test)\b)/g)].map((match) => ({
    target: match[1] ?? match[2],
    written: match[0],
  }));
}

/** Every path, link and npm script the document names, in order. The same target on two lines is two signals. */
export function signalsOf(text: string): Signal[] {
  const signals: Signal[] = [];
  let fence: string | null = null;
  text.split(/\r?\n/).forEach((content, index) => {
    const line = index + 1;
    const add = (kind: SignalKind, target: string, written: string) => {
      if (!signals.some((s) => s.line === line && s.kind === kind && s.target === target))
        signals.push({ kind, target, written, line });
    };
    const mark = /^\s*(`{3,}|~{3,})/.exec(content)?.[1];
    if (mark && (fence === null || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence === null ? mark : null;
      return;
    }
    if (fence !== null) {
      // A code block shows example paths, but its commands are meant to be run.
      for (const { target, written } of scriptsIn(content)) add('script', target, written);
      return;
    }
    for (const [, span] of content.matchAll(/`([^`]+)`/g)) {
      const path = spanPath(span);
      if (path) add('path', path, span);
      for (const { target, written } of scriptsIn(span)) add('script', target, written);
    }
    for (const [, href] of content.replace(/`[^`]*`/g, '``').matchAll(/\]\(<?([^)\s>]+)/g)) {
      const path = rootPath(href.replace(/[#?].*$/, ''));
      if (path) add('link', path, href);
    }
  });
  return signals;
}

export type Repair = { line: number; target: string; replacement: string };

/**
 * The gate a later agent's answer has to pass (stage 2 of #1615; nothing calls it yet). A repair can only put another path or script name in
 * the place of a reported one, so no answer can reword a rule, loosen a policy or touch a line without a finding. The caller then has to
 * confirm with `signalsOf` that every replacement exists. Returns the new document, or null when any part of the answer is not allowed.
 */
export function applyRepairs(text: string, findings: readonly Signal[], repairs: readonly Repair[]): string | null {
  if (!repairs.length || repairs.length > findings.length) return null;
  const lines = text.split('\n');
  const used = new Set<Signal>();
  for (const { line, target, replacement } of repairs) {
    const finding = findings.find((entry) => entry.line === line && entry.target === target && !used.has(entry));
    if (!finding || replacement === target) return null;
    const valid = finding.kind === 'script' ? /^[\w:.-]*\w$/.test(replacement) : rootPath(replacement) === replacement;
    const current = lines[line - 1];
    // The reported text must stand on the line exactly once, or it is open which one is meant.
    if (!valid || replacement.length > MAX_TARGET || current?.split(finding.written).length !== 2) return null;
    const written = finding.written.replace(target, () => replacement);
    if (written === finding.written) return null;
    lines[line - 1] = current.replace(finding.written, () => written);
    used.add(finding);
  }
  return lines.join('\n');
}
