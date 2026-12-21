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
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from 'node:fs';
import { mkdir, open, readFile, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';

export interface StateFiles {
  readText(file: string): Promise<string>;
  writeText(file: string, value: string, options?: StateWriteOptions): Promise<void>;
}

export interface StateWriteOptions {
  /** Copy the file being replaced to `<file>.bak` first, so a ledger that later turns out damaged has its last good generation beside it. */
  keepPrevious?: boolean;
}

/** The part of a file handle the atomic write uses; a test passes a fake that records the order of calls. */
export type StateFileHandle = Pick<FileHandle, 'writeFile' | 'sync' | 'close'>;

/** The filesystem calls of the atomic write, passed in so tests can observe their order. */
export interface StateFileSystem {
  mkdir(dir: string): Promise<unknown>;
  open(path: string, flags: string, mode: number): Promise<StateFileHandle>;
  openDirectory(path: string): Promise<StateFileHandle>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string): Promise<void>;
  readText(path: string): Promise<string>;
}

const nodeStateFileSystem: StateFileSystem = {
  mkdir: (dir) => mkdir(dir, { recursive: true }),
  open: (path, flags, mode) => open(path, flags, mode),
  openDirectory: (path) => open(path, 'r'),
  rename,
  rm: (path) => rm(path, { force: true }),
  readText: (path) => readFile(path, 'utf8'),
};

/**
 * Same-directory atomic replace. A failed write must not damage the previous ledger.
 * The temporary file is synced before the rename, so a power loss cannot publish a name whose data never reached the disk.
 */
export function createStateFiles(fs: StateFileSystem = nodeStateFileSystem): StateFiles {
  return {
    readText: (file) => fs.readText(file),
    async writeText(file, value, options) {
      await fs.mkdir(dirname(file));
      if (options?.keepPrevious) await keepPrevious(fs, file);
      await replaceFile(fs, file, value);
    },
  };
}

/**
 * The backup is best effort. A missing previous file (the first write) or a backup that cannot be written must not block the
 * new ledger, which is committed atomically anyway; the operator then has no `.bak` for that generation.
 */
async function keepPrevious(fs: StateFileSystem, file: string): Promise<void> {
  try {
    await replaceFile(fs, file + '.bak', await fs.readText(file));
  } catch {
    // Nothing to keep yet, or the backup could not be written.
  }
}

async function replaceFile(fs: StateFileSystem, file: string, value: string): Promise<void> {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(value);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await fs.rm(temp).catch(() => {});
    throw error;
  }
  await syncDirectory(fs, dirname(file));
}

/**
 * A ledger that cannot be read stops the start, and nothing is restored on its own: the `.bak` copy may be older than the last write.
 * The message tells the operator how to restore it by hand.
 */
export function unreadableLedger(label: string, file: string, reason: string): Error {
  return new Error(
    label +
      ': ' +
      file +
      ' cannot be read (' +
      reason +
      '). ForgeHands does not restore it on its own. The generation before the last write is kept at ' +
      file +
      '.bak when one was written. To recover: stop ForgeHands, keep the damaged file for inspection, copy ' +
      file +
      '.bak over ' +
      file +
      ' and start again.',
  );
}

/**
 * The rename is already done when this runs, so a directory that cannot be synced must not fail the write.
 * Windows cannot open a directory for sync; there the rename is the durability the platform offers.
 */
async function syncDirectory(fs: StateFileSystem, dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const handle = await fs.openDirectory(dir);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // The new file is already published; the next write syncs the directory again.
  }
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
