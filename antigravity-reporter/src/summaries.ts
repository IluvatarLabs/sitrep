// Read-only metadata reader for Antigravity's per-app `conversation_summaries.db` (SQLite WAL) and `annotations/<id>.pbtxt`
// title fallback. Opens SQLite strictly `{ readOnly: true }`, runs single statements to completion so no read transaction holds
// back Antigravity's WAL checkpoints, and never creates or modifies any file.
//
// Note: `conversation_summaries.status` lags behind live execution; this module reads ONLY metadata (title, workspace_uris,
// parent_conversation_id, agent_name, nesting_depth, step_count, last_modified_time, not_fully_idle, killed), never live status.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SUMMARIES_DB = 'conversation_summaries.db';
const MAX_ANNOTATION_BYTES = 64 * 1024;
const CACHE_TTL_MS = 3000;
const SQLITE_TIMEOUT_MS = 2000;
const VALID_ID = /^[A-Za-z0-9_-]{1,120}$/;

const DEFAULT_APP_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const;

/** Metadata for one conversation from `conversation_summaries.db` (plus annotation title fallback). */
export interface SummaryRow {
  id: string;
  appDir: string;
  title: string | null;
  workspacePath: string | null;
  parentId: string | null;
  agentName: string | null;
  nestingDepth: number;
  stepCount: number;
  lastModifiedAt: number | null;
  notFullyIdle: boolean;
  killed: boolean;
}

/**
 * Derives SITREP's `hostSurface` from an Antigravity app data directory or transcript path:
 * `antigravity-cli` -> `'terminal'`, `antigravity-ide` -> `'IDE'`, `antigravity` -> `'desktop'`, else `null`.
 */
export function hostSurfaceFromPath(p: string | null | undefined): string | null {
  if (!p) return null;
  const parts = path.normalize(p).split(path.sep);
  if (parts.includes('antigravity-cli')) return 'terminal';
  if (parts.includes('antigravity-ide')) return 'IDE';
  if (parts.includes('antigravity')) return 'desktop';
  return null;
}

/** Parses SQLite datetime strings (`YYYY-MM-DD HH:MM:SS.ffffff+00:00`), ISO strings, or epoch seconds/ms into epoch ms. */
function parseTime(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v <= 0) return null;
    return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
  }
  const iso = trimmed.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Converts Antigravity's `workspace_uris` JSON string array of `file://` URIs into the first local directory path. */
function firstWorkspacePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'file:') return path.normalize(fileURLToPath(u));
    } catch {
      // ignore non-file or malformed URI
    }
  }
  return null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);
const bool = (v: unknown): boolean => v === 1 || v === true || v === '1' || v === 'true';

/**
 * Extracts a top-level `title: "..."` string from an Antigravity `annotations/<id>.pbtxt` file.
 * Tracks brace depth so nested message fields named `title` are ignored.
 */
export function parsePbtxtTitle(text: string): string | null {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!inString && depth === 0 && !line.startsWith('#')) {
      const m = /^title\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
      if (m) {
        const unescaped = m[1]!
          .replace(/\\([nrt"'\\])/g, (_all, ch: string) =>
            ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
          )
          .trim();
        if (unescaped) return unescaped;
      }
    }
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i]!;
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '#') break;
        if (ch === '"') inString = true;
        else if (ch === '{' || ch === '<') depth++;
        else if ((ch === '}' || ch === '>') && depth > 0) depth--;
      }
    }
  }
  return null;
}

/** Reads `annotations/<id>.pbtxt` title fallback safely (regular files only, capped at 64 KB). */
function readAnnotationTitle(appDir: string, id: string): string | null {
  if (!VALID_ID.test(id)) return null;
  const file = path.join(appDir, 'annotations', `${id}.pbtxt`);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_ANNOTATION_BYTES) return null;
    return parsePbtxtTitle(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

interface DirCache {
  dbPath: string;
  marker: string;
  readAt: number;
  rows: Map<string, SummaryRow>;
  annotationTitles: Map<string, { mtimeMs: number; title: string | null }>;
  lastError: string | null;
}

/** Lightweight marker of `.db` + `-wal` mtimes/sizes so unchanged stores skip SQLite queries. */
function dbMarker(dbPath: string): string | null {
  const part = (p: string): string | null => {
    try {
      const st = fs.statSync(p);
      return st.isFile() ? `${String(st.ino)}:${String(st.size)}:${String(Math.trunc(st.mtimeMs))}` : null;
    } catch {
      return null;
    }
  };
  const main = part(dbPath);
  if (!main) return null;
  return `${main}|${part(`${dbPath}-wal`) ?? ''}`;
}

const WANTED_COLUMNS = [
  'conversation_id',
  'title',
  'step_count',
  'last_modified_time',
  'workspace_uris',
  'parent_conversation_id',
  'agent_name',
  'nesting_depth',
  'not_fully_idle',
  'killed',
  'app_data_dir',
] as const;

export class SummaryStore {
  private readonly dirs = new Map<string, DirCache>();

  constructor(private readonly log: (line: string) => void) {
    const gemini = path.join(os.homedir(), '.gemini');
    for (const name of DEFAULT_APP_DIRS) this.addDir(path.join(gemini, name));
    const envDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
    if (envDir && path.isAbsolute(envDir)) this.addDir(envDir);
  }

  /** Registers an Antigravity app data directory (e.g., from hook `ANTIGRAVITY_APP_DATA_DIR` or `transcriptPath`). */
  addDir(dir: string): void {
    const clean = path.normalize(dir);
    if (this.dirs.has(clean)) return;
    this.dirs.set(clean, {
      dbPath: path.join(clean, SUMMARIES_DB),
      marker: '',
      readAt: 0,
      rows: new Map(),
      annotationTitles: new Map(),
      lastError: null,
    });
  }

  /** Infers and registers the app data dir from `<appDir>/brain/<cid>/.system_generated/logs/transcript*.jsonl`. */
  addFromTranscript(transcriptPath: string): string | null {
    const clean = path.normalize(transcriptPath);
    const logs = path.dirname(clean);
    const gen = path.dirname(logs);
    const conv = path.dirname(gen);
    const brain = path.dirname(conv);
    if (path.basename(brain) !== 'brain') return null;
    const appDir = path.dirname(brain);
    if (appDir && path.isAbsolute(appDir)) {
      this.addDir(appDir);
      return appDir;
    }
    return null;
  }

  /** Refreshes any changed `conversation_summaries.db` across all discovered app dirs (throttled by CACHE_TTL_MS). */
  refresh(now: number): void {
    for (const [appDir, cache] of this.dirs) {
      if (now - cache.readAt < CACHE_TTL_MS) continue;
      const marker = dbMarker(cache.dbPath);
      cache.readAt = now;
      if (marker === null) continue;
      if (marker === cache.marker) continue;
      this.readDir(appDir, cache, marker);
    }
  }

  /** Looks up metadata for `id` across all discovered app dirs, filling blank titles from `annotations/<id>.pbtxt`. */
  get(id: string): SummaryRow | null {
    let best: SummaryRow | null = null;
    for (const [appDir, cache] of this.dirs) {
      const row = cache.rows.get(id);
      if (!row) continue;
      if (!best || (row.lastModifiedAt ?? 0) > (best.lastModifiedAt ?? 0)) best = row;
      if (!row.title) {
        const ann = this.annotationTitle(appDir, cache, id);
        if (ann) row.title = ann;
      }
    }
    return best;
  }

  /** Looks up a title from `annotations/<id>.pbtxt` even when no DB row exists yet. */
  fallbackTitle(id: string, preferredDir?: string | null): string | null {
    if (preferredDir) {
      this.addDir(preferredDir);
      const cache = this.dirs.get(path.normalize(preferredDir));
      if (cache) {
        const t = this.annotationTitle(path.normalize(preferredDir), cache, id);
        if (t) return t;
      }
    }
    for (const [appDir, cache] of this.dirs) {
      const t = this.annotationTitle(appDir, cache, id);
      if (t) return t;
    }
    return null;
  }

  /** Walks `parent_conversation_id` up to the root conversation id (cycle-safe, bounded to depth 32). */
  rootOf(id: string): { rootId: string; parentId: string | null } {
    const first = this.get(id);
    const directParent = first?.parentId && first.parentId !== id ? first.parentId : null;
    if (!directParent) return { rootId: id, parentId: null };
    const seen = new Set<string>([id]);
    let cur = directParent;
    for (let depth = 0; depth < 32; depth++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const p = this.get(cur)?.parentId;
      if (!p || p === cur) break;
      cur = p;
    }
    return { rootId: cur, parentId: directParent };
  }

  /** All known app data dirs, for resolving transcript paths when hooks have not provided one. */
  appDirs(): string[] {
    return [...this.dirs.keys()];
  }

  private annotationTitle(appDir: string, cache: DirCache, id: string): string | null {
    if (!VALID_ID.test(id)) return null;
    const file = path.join(appDir, 'annotations', `${id}.pbtxt`);
    let mtimeMs: number;
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) return null;
      mtimeMs = st.mtimeMs;
    } catch {
      cache.annotationTitles.delete(id);
      return null;
    }
    const prev = cache.annotationTitles.get(id);
    if (prev && prev.mtimeMs === mtimeMs) return prev.title;
    const title = readAnnotationTitle(appDir, id);
    cache.annotationTitles.set(id, { mtimeMs, title });
    if (cache.annotationTitles.size > 500) cache.annotationTitles.delete(cache.annotationTitles.keys().next().value as string);
    return title;
  }

  private readDir(appDir: string, cache: DirCache, marker: string): void {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(cache.dbPath, { readOnly: true, timeout: SQLITE_TIMEOUT_MS });
      const info = db.prepare('PRAGMA table_info(conversation_summaries)').all() as Record<string, unknown>[];
      const available = new Set(info.map((c) => str(c.name)).filter((n): n is string => n !== null));
      if (!available.has('conversation_id')) {
        cache.marker = marker;
        return;
      }
      const cols = WANTED_COLUMNS.map((c) => (available.has(c) ? c : `NULL AS ${c}`)).join(', ');
      const rawRows = db.prepare(`SELECT ${cols} FROM conversation_summaries`).all() as Record<string, unknown>[];
      const next = new Map<string, SummaryRow>();
      for (const r of rawRows) {
        const id = str(r.conversation_id);
        if (!id) continue;
        const parentRaw = str(r.parent_conversation_id);
        next.set(id, {
          id,
          appDir: str(r.app_data_dir) ?? appDir,
          title: str(r.title),
          workspacePath: firstWorkspacePath(r.workspace_uris),
          parentId: parentRaw && parentRaw !== id ? parentRaw : null,
          agentName: str(r.agent_name),
          nestingDepth: num(r.nesting_depth),
          stepCount: num(r.step_count),
          lastModifiedAt: parseTime(r.last_modified_time),
          notFullyIdle: bool(r.not_fully_idle),
          killed: bool(r.killed),
        });
      }
      cache.rows = next;
      cache.marker = marker;
      cache.lastError = null;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      if (msg !== cache.lastError) this.log(`antigravity-reporter: reading ${cache.dbPath}: ${msg}`);
      cache.lastError = msg;
    } finally {
      try {
        db?.close();
      } catch {
        // already closed
      }
    }
  }
}
