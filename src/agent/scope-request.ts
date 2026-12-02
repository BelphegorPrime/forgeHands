function literalPath(path: string): boolean {
  return path === path.trim()
    && !/^[a-z]:/i.test(path)
    && !/[\\,`*?\[\]{}\p{Cc}]/u.test(path)
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

function scanLines(lines: string[]) {
  let fence: { marker: string; indent: number } | undefined;
  let listIndent = 0;
  return lines.map((original) => {
    if (fence && fence.indent && /\S/.test(original) && !original.startsWith(' '.repeat(fence.indent))) {
      fence = undefined;
    }
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(original.slice(fence.indent))?.[1];
      if (close && close[0] === fence.marker[0] && close.length >= fence.marker.length) fence = undefined;
      return { plain: false, standalone: false, openFence: fence !== undefined };
    }

    let line = original;
    const continued = listIndent > 0 && line.startsWith(' '.repeat(listIndent));
    const prefix = continued ? listIndent : 0;
    line = line.slice(prefix);
    const item = /^( {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4})(?=\S)/.exec(line);
    if (item) {
      listIndent = prefix + item[1].length;
      line = line.slice(item[1].length);
    } else if (!continued && /\S/.test(original)) {
      listIndent = 0;
    }
    const open = /^ {0,3}(`{3,})([^`]*$)|^ {0,3}(~{3,})/.exec(line);
    const marker = open?.[1] ?? open?.[3];
    if (marker) fence = { marker, indent: listIndent };
    const plain = !fence && !continued && !/^(?: {0,3}>| {4}| {0,3}\t)/.test(original);
    return { plain, standalone: plain && !item, openFence: fence !== undefined };
  });
}
export function parseScopeRequest(text: string): { paths: string[]; reason: string } | null {
  const lines = text.split(/\r?\n/);
  const scan = scanLines(lines);
  const reports = lines.filter((line, i) => scan[i].standalone && /^ {0,3}Needs files:/.test(line));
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
  const scan = scanLines(lines);
  const headings = lines.map((line, i) => scan[i].standalone ? /^ {0,3}#{1,6}[ \t]+(.+?)\s*$/.exec(line)?.[1] : undefined);
  const sections = headings.flatMap((heading, i) => heading && /^(?:exact files|files|file list)\s*:?$/i.test(heading.replace(/\s+#+$/, '')) ? [i] : []);
  if (sections.length !== 1) return null;
  const start = sections[0];
  const next = headings.findIndex((heading, i) => i > start && heading !== undefined);
  let end = next < 0 ? lines.length : next;
  while (end > start + 1 && /^\s*$/.test(lines[end - 1])) end--;
  const existing = new Set(lines.slice(start + 1, end).flatMap((line, i) => {
    if (!scan[start + 1 + i].plain) return [];
    const match = /^ {0,3}[-*+][ \t]+(?:`([^`]+)`|(.+?)(?:\s+\([^()]*\))?\s*$)/.exec(line);
    return match ? [(match[1] ?? match[2]).trim()] : [];
  }));
  const additions = [...new Set(paths)].filter((path) => !existing.has(path));
  if (!additions.length) return body;
  if (scan[end - 1].openFence) return null;
  const last = 2 * (end - 1);
  const ending = parts[last + 1] ?? parts[2 * start + 1] ?? parts[1] ?? '\n';
  parts[last] += additions.map((path) => `${ending}- \`${path}\``).join('');
  return parts.join('');
}
