function literalPath(path: string): boolean {
  return path === path.trim()
    && !/^[a-z]:/i.test(path)
    && !/[\\,`*?\[\]{}\p{Cc}]/u.test(path)
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

function plainLines(lines: string[]): boolean[] {
  let fence: string | undefined;
  let listIndent: number | undefined;
  return lines.map((original) => {
    let line = original;
    const item = /^( *)(?:[-+*]|\d+[.)])[ \t]+(.*)$/.exec(line);
    if (item) {
      listIndent = item[1].length;
      line = `${' '.repeat(listIndent + 2)}${item[2]}`;
    } else if (listIndent !== undefined && line.startsWith(' '.repeat(listIndent + 4))) {
      line = line.slice(listIndent + 4);
    } else {
      listIndent = undefined;
    }
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
      return false;
    }
    const open = /^ {0,3}(`{3,})([^`]*$)|^ {0,3}(~{3,})/.exec(line);
    fence = open?.[1] ?? open?.[3];
    return !fence && !/^(?: {0,3}>| {4}| {0,3}\t)/.test(line);
  });
}

export function parseScopeRequest(text: string): { paths: string[]; reason: string } | null {
  const lines = text.split(/\r?\n/);
  const plain = plainLines(lines);
  const reports = lines.filter((line, i) => plain[i] && /^ {0,3}Needs files:/.test(line));
  if (reports.length !== 1 || reports[0].length > 2048) return null;
  const match = /^ {0,3}Needs files: (.*?) — (.*)$/.exec(reports[0]);
  if (!match) return null;
  const paths = match[1].split(',').map((path) => path.replace(/^ +| +$/g, ''));
  const reason = match[2].trim();
  if (!reason || paths.length > 20 || !paths.every(literalPath)) return null;
  return { paths: [...new Set(paths)], reason };
}

export function extendScopeFiles(body: string, paths: readonly string[]): string | null {
  if (!paths.every(literalPath)) return null;
  const parts = body.split(/(\r?\n)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  const plain = plainLines(lines);
  const headings = lines.map((line, i) => plain[i] ? /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/.exec(line)?.[1] : undefined);
  const sections = headings.flatMap((heading, i) => heading && /^(?:exact files|files|file list)\s*:?$/i.test(heading.replace(/\s+#+$/, '')) ? [i] : []);
  if (sections.length !== 1) return null;
  const start = sections[0];
  const next = headings.findIndex((heading, i) => i > start && heading !== undefined);
  let end = next < 0 ? lines.length : next;
  while (end > start + 1 && /^\s*$/.test(lines[end - 1])) end--;
  const existing = new Set(lines.slice(start + 1, end).flatMap((line, i) => {
    if (!plain[start + 1 + i]) return [];
    const match = /^ {0,3}[-*+][ \t]+(?:`([^`]+)`|(.+?)(?:\s+\([^()]*\))?\s*$)/.exec(line);
    return match ? [(match[1] ?? match[2]).trim()] : [];
  }));
  const additions = [...new Set(paths)].filter((path) => !existing.has(path));
  if (!additions.length) return body;
  let fence: string | undefined;
  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = undefined;
    } else {
      const open = /^ {0,3}(`{3,})([^`]*$)|^ {0,3}(~{3,})/.exec(line);
      fence = open?.[1] ?? open?.[3];
    }
  }
  if (fence) return null;
  const last = 2 * (end - 1);
  const ending = parts[last + 1] ?? parts[2 * start + 1] ?? parts[1] ?? '\n';
  parts[last] += additions.map((path) => `${ending}- \`${path}\``).join('');
  return parts.join('');
}
