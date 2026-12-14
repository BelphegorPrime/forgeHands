/** The character and length of an opened fenced code block. */
export type FenceMark = { char: '`' | '~'; width: number };

// A line opens a block with up to three spaces of indentation and three or more backticks or tildes. The info string of a backtick
// fence may not contain a backtick: such a line is inline code, which is how the forges render it.
export function openingFence(line: string): FenceMark | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const run = match[1] as string;
  if (run[0] === '`' && (match[2] as string).includes('`')) return null;
  return { char: run[0] as FenceMark['char'], width: run.length };
}

// A line closes the block when it repeats the same character at least as often and has only whitespace after it.
export function closesFence(line: string, fence: FenceMark): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const run = match[1] as string;
  return run[0] === fence.char && run.length >= fence.width;
}
