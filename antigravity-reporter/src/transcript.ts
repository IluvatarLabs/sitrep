// Append-only JSONL transcript reader for Antigravity (`transcript_full.jsonl`, fallback `transcript.jsonl`).
// Uses codex-reporter's `JsonlTail` (read-only, inode/offset tracked, never writes or locks the transcript).
//
// Verified Antigravity transcript invariants (agy 1.5.24):
// - `step_index` is strictly unique and monotonic per file.
// - `PLANNER_RESPONSE.input_tokens` is ALREADY uncached input (never subtract `cache_read_tokens`);
//   full prompt context is `input_tokens + cache_read_tokens (+ cache_write_tokens if present)`.
// - `PLANNER_RESPONSE.model` carries effort suffixes (`-minimal|-low|-medium|-high|-xhigh|-max|-thinking`).
// - `GENERIC` tool outputs follow `PLANNER_RESPONSE.tool_calls` in call order, prefixed by `Created At:` / `Completed At:`
//   RFC3339 lines; `run_command` non-zero exits write `Command exited with code <N>.` right after `Completed At:`.
import fs from 'node:fs';
import path from 'node:path';
import { callHash, longLine, type ModelUsage, type TokenCounts } from '../../server/src/fleet/protocol.js';
import { JsonlTail } from '../../codex-reporter/src/spool.js';

const EFFORT_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking']);

/**
 * Splits an Antigravity model slug or parenthesized display name into its canonical base model and reasoning effort:
 * e.g. `gemini-4-neon-xhigh` -> `{ model: 'gemini-4-neon', effort: 'xhigh' }`,
 * `claude-opus-5-5-high` -> `{ model: 'claude-opus-5-5', effort: 'high' }`.
 */
export function splitModelEffort(raw: string | null | undefined): { model: string | null; effort: string | null } {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.toLowerCase() === 'auto') return { model: null, effort: null };
  // Parenthesized display form: "Gemini 4 Neon (High)"
  if (s.endsWith(')')) {
    const open = s.lastIndexOf('(');
    if (open > 0) {
      const inside = s.slice(open + 1, -1).trim().toLowerCase();
      if (EFFORT_LEVELS.has(inside)) {
        const base = s.slice(0, open).trim();
        if (base) return { model: base, effort: inside };
      }
    }
  }
  if (!/\s/.test(s)) {
    const dash = s.lastIndexOf('-');
    if (dash > 0) {
      const suffix = s.slice(dash + 1).toLowerCase();
      const base = s.slice(0, dash);
      if (EFFORT_LEVELS.has(suffix) && /[A-Za-z0-9]/.test(base)) {
        return { model: base, effort: suffix };
      }
    }
  }
  return { model: s, effort: null };
}

const OPEN_REQ = '<USER_REQUEST>';
const CLOSE_REQ = '</USER_REQUEST>';

/** Strips Antigravity's `<USER_REQUEST>\n...\n</USER_REQUEST>` wrapper in linear time when present. */
export function stripUserRequest(raw: string): string {
  const start = raw.indexOf(OPEN_REQ);
  if (start !== -1) {
    const inner = start + OPEN_REQ.length;
    const end = raw.lastIndexOf(CLOSE_REQ);
    if (end >= inner) return raw.slice(inner, end).trim();
  }
  return raw.trim();
}

export interface TranscriptToolCall {
  name: string;
  args: Record<string, unknown>;
  rawArgs: string;
  callHash: string | null;
}

export type TranscriptStep =
  | {
      kind: 'userInput';
      stepIndex: number;
      at: number | null;
      text: string;
    }
  | {
      kind: 'planner';
      stepIndex: number;
      at: number | null;
      status: string | null;
      model: string | null;
      effort: string | null;
      tokens: TokenCounts | null;
      /** `input + cacheRead + cacheWrite`, or null when no prompt tokens were recorded on this step. */
      contextTokens: number | null;
      tier: ModelUsage['tier'];
      thinking: string;
      content: string;
      toolCalls: TranscriptToolCall[];
    }
  | {
      kind: 'toolResult';
      stepIndex: number;
      at: number | null;
      status: string | null;
      startedAt: number | null;
      completedAt: number | null;
      /** Tool output with leading `Created At:` / `Completed At:` lines stripped. */
      output: string;
      /** Non-zero (or explicitly reported) `run_command` exit code, else null. */
      exitCode: number | null;
      /** Output after stripping the leading `Command exited with code N.` status line, for issue grouping. */
      errorBody: string;
    }
  | {
      kind: 'system';
      stepIndex: number;
      at: number | null;
    };

const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

function parseIso(v: unknown): number | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const ms = Date.parse(v.trim());
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Strips leading `Created At: <RFC3339>` and `Completed At: <RFC3339>` lines Antigravity prefixes onto tool outputs,
 * returning both timestamps and the remaining output body.
 */
export function parseToolOutput(content: string): { startedAt: number | null; completedAt: number | null; output: string; exitCode: number | null; errorBody: string } {
  let startedAt: number | null = null;
  let completedAt: number | null = null;
  let rest = content;
  while (true) {
    const nl = rest.indexOf('\n');
    const line = (nl === -1 ? rest : rest.slice(0, nl)).replace(/\r$/, '');
    if (line.startsWith('Created At: ')) {
      const ts = parseIso(line.slice('Created At: '.length));
      if (ts !== null) {
        startedAt = ts;
        rest = nl === -1 ? '' : rest.slice(nl + 1);
        continue;
      }
    } else if (line.startsWith('Completed At: ')) {
      const ts = parseIso(line.slice('Completed At: '.length));
      if (ts !== null) {
        completedAt = ts;
        rest = nl === -1 ? '' : rest.slice(nl + 1);
        continue;
      }
    }
    break;
  }
  let exitCode: number | null = null;
  let errorBody = rest;
  const exitMatch = /^Command exited with code (-?\d+)\.?(?:\r?\n|$)/.exec(rest);
  if (exitMatch) {
    const code = Number(exitMatch[1]);
    if (Number.isSafeInteger(code)) {
      exitCode = code;
      const after = rest.slice(exitMatch[0].length).trim();
      errorBody = after || rest;
    }
  }
  return { startedAt, completedAt, output: rest, exitCode, errorBody };
}

function parseToolCalls(raw: unknown): TranscriptToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: TranscriptToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.name !== 'string' || !o.name.trim()) continue;
    const name = o.name.trim();
    const args = o.args && typeof o.args === 'object' && !Array.isArray(o.args) ? (o.args as Record<string, unknown>) : {};
    let rawArgs = '';
    try {
      rawArgs = o.args === undefined || o.args === null ? '' : typeof o.args === 'string' ? o.args : JSON.stringify(o.args);
    } catch {
      rawArgs = '';
    }
    out.push({ name, args, rawArgs, callHash: callHash(name, rawArgs) });
  }
  return out;
}

/** Parses one JSONL line from `transcript_full.jsonl` or `transcript.jsonl`; null for malformed or unrecognized lines. */
export function parseTranscriptLine(line: string): TranscriptStep | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  const stepIndex = typeof o.step_index === 'number' && Number.isFinite(o.step_index) ? Math.trunc(o.step_index) : -1;
  if (stepIndex < 0) return null;
  const source = typeof o.source === 'string' ? o.source : '';
  const type = typeof o.type === 'string' ? o.type : '';
  const status = typeof o.status === 'string' && o.status ? o.status : null;
  const at = parseIso(o.created_at);
  const content = typeof o.content === 'string' ? o.content : '';

  if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
    return { kind: 'userInput', stepIndex, at, text: stripUserRequest(content) };
  }

  if (type === 'PLANNER_RESPONSE') {
    const { model, effort } = splitModelEffort(typeof o.model === 'string' ? o.model : null);
    const input = nonNeg(o.input_tokens);
    const cacheRead = nonNeg(o.cache_read_tokens);
    const output = nonNeg(o.output_tokens);
    const cacheWrite = nonNeg(o.cache_write_tokens);
    const hasTokens = input + output + cacheRead + cacheWrite > 0;
    const promptTokens = input + cacheRead + cacheWrite;
    const tier: ModelUsage['tier'] = model && promptTokens > longLine(model) ? 'long' : 'std';
    return {
      kind: 'planner',
      stepIndex,
      at,
      status,
      model,
      effort,
      tokens: hasTokens ? { input, output, cacheRead, cacheWrite } : null,
      contextTokens: promptTokens > 0 ? promptTokens : null,
      tier,
      thinking: typeof o.thinking === 'string' ? o.thinking : '',
      content,
      toolCalls: parseToolCalls(o.tool_calls),
    };
  }

  const toolCalls = parseToolCalls(o.tool_calls);
  if (type === 'GENERIC' && source === 'MODEL' && toolCalls.length === 0) {
    const parsedOut = parseToolOutput(content);
    return { kind: 'toolResult', stepIndex, at, status, ...parsedOut };
  }

  if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') {
    return { kind: 'system', stepIndex, at };
  }
  return null;
}

/**
 * Resolves the best readable transcript path for a conversation: prefers `transcript_full.jsonl`, falling back to
 * `transcript.jsonl` beside it (or under `<appDir>/brain/<cid>/.system_generated/logs/`).
 */
export function resolveTranscriptPath(preferred: string | null, appDirs: readonly string[], cid: string): string | null {
  const candidates: string[] = [];
  if (preferred) {
    candidates.push(preferred);
    const base = path.basename(preferred);
    const dir = path.dirname(preferred);
    if (base === 'transcript_full.jsonl') candidates.push(path.join(dir, 'transcript.jsonl'));
    else if (base === 'transcript.jsonl') candidates.unshift(path.join(dir, 'transcript_full.jsonl'));
  }
  for (const appDir of appDirs) {
    const logs = path.join(appDir, 'brain', cid, '.system_generated', 'logs');
    candidates.push(path.join(logs, 'transcript_full.jsonl'), path.join(logs, 'transcript.jsonl'));
  }
  const seen = new Set<string>();
  for (const c of candidates) {
    const norm = path.normalize(c);
    if (seen.has(norm)) continue;
    seen.add(norm);
    try {
      if (fs.statSync(norm).isFile()) return norm;
    } catch {
      // not present yet
    }
  }
  return null;
}

/** Tails one conversation's transcript file, deduplicating steps by `step_index` even across file fallback upgrades. */
export class TranscriptReader {
  private tail: JsonlTail | null = null;
  private readonly seenSteps = new Set<number>();
  private currentPath: string | null = null;

  /** Updates the target path (upgrading from `transcript.jsonl` to `transcript_full.jsonl` if the full file appears). */
  attach(filePath: string | null): void {
    if (!filePath) return;
    const norm = path.normalize(filePath);
    if (this.currentPath === norm) return;
    // Only upgrade from transcript.jsonl to transcript_full.jsonl, or attach initially.
    if (this.currentPath && path.basename(this.currentPath) === 'transcript_full.jsonl' && path.basename(norm) === 'transcript.jsonl') {
      return;
    }
    this.currentPath = norm;
    this.tail = new JsonlTail(norm);
  }

  /** Reads up to `budget` bytes of new transcript steps, skipping any `step_index` already processed. */
  read(budget: number): { steps: TranscriptStep[]; bytes: number } {
    if (!this.tail) return { steps: [], bytes: 0 };
    const before = this.tail.offset;
    const lines = this.tail.read(budget);
    const bytes = Math.max(0, this.tail.offset - before);
    const steps: TranscriptStep[] = [];
    for (const line of lines) {
      const step = parseTranscriptLine(line.text);
      if (!step || this.seenSteps.has(step.stepIndex)) continue;
      this.seenSteps.add(step.stepIndex);
      steps.push(step);
    }
    return { steps, bytes };
  }

  /** True when no file is attached yet or the attached file has been read to EOF. */
  caughtUp(): boolean {
    return this.tail ? this.tail.caughtUp() : true;
  }

  get path(): string | null {
    return this.currentPath;
  }
}
