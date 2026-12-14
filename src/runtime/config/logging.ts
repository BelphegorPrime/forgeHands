import { isAbsolute } from 'node:path';
import type { LogConfig, LogLevel } from '../../types.ts';

const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

// Standard output stays the default. A file is opt-in, and it must be an absolute path so that the operator knows where it lands after a restart.
export function parseLogging(env: NodeJS.ProcessEnv): LogConfig {
  const level = (env.LOG_LEVEL || 'info').trim().toLowerCase();
  if (!LEVELS.includes(level as LogLevel))
    throw new Error('LOG_LEVEL must be debug, info, warn or error, not ' + level);
  const file = (env.LOG_FILE || '').trim();
  if (file && !isAbsolute(file)) throw new Error('LOG_FILE must be an absolute path');
  return { level: level as LogLevel, file: file || null };
}
