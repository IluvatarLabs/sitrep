// antigravity-reporter configuration: reads ANTIGRAVITY_REPORTER_* settings with fallback to the shared
// CODEX_REPORTER_* settings, plus optional path overrides for Antigravity's CLI/IDE data folders and Poly.
//
//   ANTIGRAVITY_REPORTER_SERVER_URL        dashboard server URL (fallback: CODEX_REPORTER_SERVER_URL, default http://127.0.0.1:7487)
//   ANTIGRAVITY_REPORTER_TOKEN             admin secret sent as X-Sitrep-Token (fallback: CODEX_REPORTER_TOKEN)
//   ANTIGRAVITY_REPORTER_CAPTURE           off | trace | full (fallback: CODEX_REPORTER_CAPTURE, default trace)
//   ANTIGRAVITY_REPORTER_ACTIVITY_FEED     on unless off/false/0 (fallback: CODEX_REPORTER_ACTIVITY_FEED, default on)
//   ANTIGRAVITY_CLI_DIR                    Antigravity CLI data dir (default ~/.gemini/antigravity-cli)
//   ANTIGRAVITY_IDE_DIR                    Antigravity IDE data dir (default ~/.gemini/antigravity)
//   POLY_DATA                              Poly data dir for surface detection (default ~/.poly)
//   ANTIGRAVITY_REPORTER_AGY_BIN           agy executable for version detection (default agy)
//   ANTIGRAVITY_REPORTER_ACTIVE_WINDOW_MS  how long an idle session stays live before reporting done (default 300000)
import os from 'node:os';
import path from 'node:path';
import { CAPTURE_LEVELS, type CaptureLevel } from '../../server/src/fleet/protocol.js';

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:7487';
export const DEFAULT_ACTIVE_WINDOW_MS = 300_000;

export interface AntigravityConfig {
  serverUrl: string;
  token: string;
  capture: CaptureLevel;
  activityFeed: boolean;
  cliDir: string;
  ideDir: string;
  polyDir: string;
  agyBin: string;
  activeWindowMs: number;
}

/** Loads a `.env` file in the working directory when one exists, matching codex-reporter/src/config.ts. */
export function loadDotEnv(): void {
  try {
    process.loadEnvFile();
  } catch {
    // no .env here: the environment alone
  }
}

/** Expands a leading `~` or `~/` against `home`, then resolves to an absolute path. */
export function expandHome(raw: string, home = os.homedir()): string {
  if (raw === '~') return path.resolve(home);
  if (raw.startsWith('~/')) return path.resolve(home, raw.slice(2));
  return path.resolve(raw);
}

/** Reads configuration from `envObj` without touching globals. Throws on an invalid capture level. */
export function readConfig(envObj: NodeJS.ProcessEnv = process.env, home = os.homedir()): AntigravityConfig {
  const get = (...keys: string[]): string => {
    for (const k of keys) {
      const v = envObj[k]?.trim();
      if (v) return v;
    }
    return '';
  };

  const serverUrl = get('ANTIGRAVITY_REPORTER_SERVER_URL', 'CODEX_REPORTER_SERVER_URL') || DEFAULT_SERVER_URL;
  const token = get('ANTIGRAVITY_REPORTER_TOKEN', 'CODEX_REPORTER_TOKEN');

  const rawCapture = (get('ANTIGRAVITY_REPORTER_CAPTURE', 'CODEX_REPORTER_CAPTURE') || 'trace').toLowerCase();
  if (!(CAPTURE_LEVELS as readonly string[]).includes(rawCapture)) {
    throw new Error(`ANTIGRAVITY_REPORTER_CAPTURE: "${rawCapture}" is not off, trace or full`);
  }

  const rawFeed = get('ANTIGRAVITY_REPORTER_ACTIVITY_FEED', 'CODEX_REPORTER_ACTIVITY_FEED').toLowerCase();
  const activityFeed = !['off', 'false', '0'].includes(rawFeed);

  const cliRaw = get('ANTIGRAVITY_CLI_DIR');
  const ideRaw = get('ANTIGRAVITY_IDE_DIR');
  const polyRaw = get('POLY_DATA');
  const agyBin = get('ANTIGRAVITY_REPORTER_AGY_BIN') || 'agy';

  const rawWindow = get('ANTIGRAVITY_REPORTER_ACTIVE_WINDOW_MS');
  const parsedWindow = rawWindow ? Number(rawWindow) : Number.NaN;
  const activeWindowMs = Number.isFinite(parsedWindow) && parsedWindow >= 10_000 ? Math.round(parsedWindow) : DEFAULT_ACTIVE_WINDOW_MS;

  return {
    serverUrl,
    token,
    capture: rawCapture as CaptureLevel,
    activityFeed,
    cliDir: cliRaw ? expandHome(cliRaw, home) : path.join(home, '.gemini', 'antigravity-cli'),
    ideDir: ideRaw ? expandHome(ideRaw, home) : path.join(home, '.gemini', 'antigravity'),
    polyDir: polyRaw ? expandHome(polyRaw, home) : path.join(home, '.poly'),
    agyBin,
    activeWindowMs,
  };
}
