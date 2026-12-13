import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const fileSize = 65_536;

export async function readSlot(path: string) {
  let fd: Awaited<ReturnType<typeof open>>;
  try {
    fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > fileSize) throw new Error('invalid release plan receipt');
    const buf = Buffer.alloc(fileSize + 1);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    if (bytesRead !== stat.size) throw new Error('invalid release plan receipt');
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, bytesRead));
  } finally {
    await fd.close();
  }
}

/** Atomically reserve a private, versioned slot before an external non-idempotent write. */
export async function reservePlanSlot(
  dir: string,
  name: string,
  content: string,
): Promise<'won' | 'seen' | 'different'> {
  if (Buffer.byteLength(content) > fileSize) throw new Error('release plan slot too large');
  const temp = join(dir, '.' + randomUUID() + '.tmp');
  try {
    const fd = await open(temp, 'wx', 0o600);
    try {
      await fd.writeFile(content);
      await fd.sync();
    } finally {
      await fd.close();
    }
    const path = join(dir, name);
    try {
      await link(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return (await readSlot(path)) === content ? 'seen' : 'different';
    }
    const fdDir = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await fdDir.sync();
    } finally {
      await fdDir.close();
    }
    return 'won';
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
