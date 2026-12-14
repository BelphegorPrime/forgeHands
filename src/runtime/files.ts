import { randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  renameSync,
  realpathSync,
  rmSync,
  statSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';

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
      try {
        await writeFile(temp, value, { flag: 'wx', mode: 0o600 });
        await rename(temp, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(temp, { force: true }).catch(() => {});
        throw error;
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

const MAX_CONFIG_BYTES = 256 * 1024;

export class ConfigFileMissing extends Error {
  constructor() {
    super('FORGEHANDS_CONFIG_FILE is missing');
  }
}

function stageConfig(path: string, text: string, publish: (temp: string) => void): void {
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new Error('FORGEHANDS_CONFIG_FILE exceeds 256 KiB');
  const temp = join(dirname(resolve(path)), '.forgehands-config-' + randomUUID() + '.tmp');
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
    publish(temp);
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      try {
        rmSync(temp, { force: true });
      } catch {
        // A leftover private temp file cannot replace or partly publish the config.
      }
    }
  }
}

function bootstrap(path: string, defaults: string): void {
  try {
    stageConfig(path, defaults, (temp) => {
      try {
        linkSync(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    });
  } catch {
    throw new Error(
      'FORGEHANDS_CONFIG_FILE is missing and could not be created; mount its existing directory writable for the first start',
    );
  }
}

function replaceMigratedConfig(path: string, previous: string, migrated: string): void {
  // A concurrent edit must not knowingly be overwritten. Configuration lives on an operator-owned volume.
  const verify = () => {
    if (readConfigText(path) !== previous) throw new Error('configuration changed during migration; restart to retry');
  };
  verify();
  // Save exact source bytes once under a unique private name before publishing a different document.
  const backup = path + '.before-migration-' + randomUUID() + '.bak';
  stageConfig(backup, previous, (temp) => linkSync(temp, backup));
  stageConfig(path, migrated, (temp) => {
    verify();
    renameSync(temp, path);
  });
}

function readConfigText(path: string, defaults?: string): string {
  let fd: number | undefined;
  try {
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (defaults === undefined) throw new ConfigFileMissing();
      bootstrap(path, defaults);
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    }
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) throw new Error();
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    for (;;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      offset += n;
      if (offset > MAX_CONFIG_BYTES) throw new Error();
      if (!n) return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('FORGEHANDS_CONFIG_FILE is missing')) throw error;
    throw new Error('FORGEHANDS_CONFIG_FILE must be a readable regular UTF-8 file of at most 256 KiB');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface FileService extends StateFiles {
  readConfigText(path: string, defaults?: string): string;
  replaceMigratedConfig(path: string, previous: string, migrated: string): void;
  stateDirectory(path: string): string;
  watch(path: string, change: () => void): () => void;
}

export function createFileService(): FileService {
  return {
    ...createStateFiles(),
    readConfigText,
    replaceMigratedConfig,
    stateDirectory,
    watch(path, change) {
      // Stat polling observes both in-place edits and editors that replace the file by renaming it.
      watchFile(path, { interval: 500, persistent: false }, change);
      return () => unwatchFile(path, change);
    },
  };
}
