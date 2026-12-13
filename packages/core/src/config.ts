import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PORT } from '@bxs/contract';

export type LogLevel = 'debug' | 'info' | 'silent';

export interface Config {
  port: number;
  dbPath: string;
  beeperBaseUrl: string;
  beeperToken: string | null;
  webDist: string;
  /** The owner's own icon files, kept out of the repository (see http/icons.ts). */
  iconsDir: string;
  forceDry: boolean;
  reconcileMs: number;
  sendExpiryMs: number;
  logLevel: LogLevel;
}

function int(value: string | undefined, fallback: number, min: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const level = env.BXS_LOG;
  return {
    port: int(env.BXS_PORT, DEFAULT_PORT, 0),
    dbPath: env.BXS_DB || join(homedir(), '.bxs', 'bxs.sqlite'),
    beeperBaseUrl: (env.BEEPER_BASE_URL || 'http://localhost:23373').replace(/\/+$/, ''),
    beeperToken: env.BEEPER_ACCESS_TOKEN?.trim() || null,
    webDist: env.BXS_WEB_DIST || 'packages/web/dist',
    iconsDir: env.BXS_ICONS_DIR || 'local/icons',
    forceDry: env.BXS_FORCE_DRY === '1',
    reconcileMs: int(env.BXS_RECONCILE_MS, 30_000, 50),
    sendExpiryMs: int(env.BXS_SEND_EXPIRY_MS, 600_000, 1),
    logLevel: level === 'debug' || level === 'silent' ? level : 'info',
  };
}
