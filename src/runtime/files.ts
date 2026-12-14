import { randomUUID } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, parse } from 'node:path';

export interface StateFiles {
  readText(file: string): Promise<string>;
  writeText(file: string, value: string): Promise<void>;
}

/** Same-directory atomic replace. A failed write must not damage the previous ledger. */
export function createStateFiles(): StateFiles {
  return {
    readText: (file) => readFile(file, 'utf8'),
    async writeText(file, value) {
      await mkdir(dirname(file), { recursive: true });
      const temp = file + '.' + randomUUID() + '.tmp';
      const handle = await open(temp, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(value);
        } finally {
          await handle.close();
        }
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    },
  };
}

/** A typo must not quietly initialize an empty ledger in a new directory. */
export function stateDirectory(path: string): string {
  try {
    const real = realpathSync(path);
    if (real === parse(real).root || !statSync(real).isDirectory()) throw new Error();
    accessSync(real, constants.R_OK | constants.W_OK | constants.X_OK);
    return real;
  } catch {
    throw new Error('dataDirectory must be an existing, writable directory other than the filesystem root');
  }
}
