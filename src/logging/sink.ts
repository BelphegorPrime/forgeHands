import { createWriteStream, openSync, type WriteStream } from 'node:fs';
import type { LogLevel } from '../types.ts';
import type { LogSink } from './logger.ts';

/** Warnings and errors go to stderr, the rest to stdout, as a console would. */
export function stdioSink(
  out: NodeJS.WritableStream = process.stdout,
  err: NodeJS.WritableStream = process.stderr,
): LogSink {
  return {
    write(line: string, level: LogLevel) {
      (level === 'warn' || level === 'error' ? err : out).write(line);
    },
  };
}

export interface FileSink extends LogSink {
  /** Flushes the lines written so far and closes the file. */
  close(): Promise<void>;
}

/**
 * Appends to a file. The file is opened at once, so a path that cannot be written stops the start with a clear error.
 * If a later write fails, the lines go to `fallback` instead and the failure is reported there once.
 */
export function fileSink(path: string, fallback: LogSink = stdioSink(), mode = 0o640): FileSink {
  const fd = openSync(path, 'a', mode);
  let stream: WriteStream | null = createWriteStream(path, { fd, flags: 'a' });
  let reported = false;
  stream.on('error', (error) => {
    stream = null;
    if (reported) return;
    reported = true;
    const note = { level: 'error', msg: 'log file write failed; logging to the fallback', reason: error.message };
    fallback.write(JSON.stringify(note) + '\n', 'error');
  });
  return {
    write(line: string, level: LogLevel) {
      if (stream) stream.write(line);
      else fallback.write(line, level);
    },
    close() {
      const open = stream;
      stream = null;
      if (!open) return Promise.resolve();
      return new Promise<void>((resolve) => open.end(() => resolve()));
    },
  };
}
