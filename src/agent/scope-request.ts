function validLiteralPath(path: string): boolean {
  if (!path || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.includes('\\')) return false;
  if (/[\u0000-\u001f\u007f-\u009f,`*?\[\]{}]/.test(path)) return false;
  return !path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || segment.toLowerCase() === '.git');
}

export function parseScopeRequest(text: string): { paths: string[]; reason: string } | null {
  const lines = text.split(/\r?\n/);
  const eligible: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      const closing = /^\s*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (closing && closing[0] === fence.char && closing.length >= fence.length) fence = null;
      continue;
    }
    if (marker) { fence = { char: marker[0], length: marker.length }; continue; }
    if (/^\s*>/.test(line) || /^\s*"/.test(line)) continue;
    if (/^Needs files:/.test(line)) eligible.push(line);
  }
  if (eligible.length !== 1) return null;
  const line = eligible[0];
  if (line.length > 2048) return null;
  const match = /^Needs files: (.+?) — (.*)$/.exec(line);
  if (!match || !match[2].trim()) return null;
  const entries = match[1].split(',');
  if (entries.length > 20 || entries.some((path) => /[\u0000-\u001f\u007f-\u009f]/.test(path))) return null;
  const rawPaths = entries.map((path) => path.trim());
  if (rawPaths.some((path) => !validLiteralPath(path))) return null;
  return { paths: [...new Set(rawPaths)], reason: match[2].trim() };
}
