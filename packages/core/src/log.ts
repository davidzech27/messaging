import type { LogLevel } from './config.ts';

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Logs go to stderr: stdout carries only the "bxs listening" line. */
export function createLogger(level: LogLevel): Logger {
  const out = (tag: string) => (...args: unknown[]) => console.error(`[bxs ${tag}]`, ...args);
  const none = () => {};
  return {
    debug: level === 'debug' ? out('debug') : none,
    info: level === 'silent' ? none : out('info'),
    error: level === 'silent' ? none : out('error'),
  };
}

export const silentLogger: Logger = createLogger('silent');
