// Read-only reader for Antigravity CLI and IDE local session storage:
// - ~/.gemini/antigravity-cli/conversation_summaries.db (opened read-only via built-in node:sqlite)
// - ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl (cached by mtimeMs + size)
// - ~/.gemini/antigravity-cli/brain/<id>/.system_generated/subagents/<childId>.json (cached by mtimeMs + size)
// - ~/.gemini/antigravity/brain/<id>/ fallback for desktop IDE sessions without a CLI DB row
// - optional ~/.poly/chats/*.jsonl (or $POLY_DATA/chats/*.jsonl) scan for 'poly' hostSurface detection
//
// Zero crashes when any folder or database is missing. Every SQLite query is a single read-only statement run to
// completion so no read transaction stays open to block WAL checkpoints.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  LIMITS,
  longLine,
  type ActivityEntry,
  type CaptureLevel,
  type ModelUsage,
  type Plan,
  type PlanStep,
} from '../../server/src/fleet/protocol.js';
import { activityText, clip, rawText, summarizeCall } from '../../codex-reporter/src/report.js';

// Avoid static `import { DatabaseSync } from 'node:sqlite'`: Vitest strips the `node:` prefix from static imports.
const { DatabaseSync: SqliteDatabase } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

/** One conversation row from conversation_summaries.db, or a fallback entry from ~/.gemini/antigravity/brain/. */
export interface SummaryRow {
  conversationId: string;
  title: string;
  preview: string;
  stepCount: number;
  lastModifiedAt: number;
  workspaceUris: string[];
  cwd: string;
  status: string;
  source: string;
  projectId: string;
  agentName: string;
  parentConversationId: string;
  nestingDepth: number;
  notFullyIdle: boolean;
  killed: boolean;
  lastUserInputAt: number | null;
  appDataDir: string;
  fromIdeFallback: boolean;
}

/** One subagent descriptor read from .system_generated/subagents/<childId>.json. */
export interface SubagentDescriptor {
  conversationId: string;
  typeName: string;
  role: string;
  state: string;
  spawnStepIndex: number | null;
  workspaceUris: string[];
}

export interface TranscriptTurn {
  stepIndex: number;
  at: number;
  prompt: string | null;
}

export interface TranscriptRequest {
  stepIndex: number;
  at: number;
  model: string | null;
  effort: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  text: string | null;
  thinking: string | null;
  status: string;
  error: string | null;
  toolCount: number;
}

export interface TranscriptToolCall {
  plannerStep: number;
  index: number;
  name: string;
  args: Record<string, unknown>;
  argsJson: string;
  startedAt: number;
  completedAt: number | null;
  status: 'running' | 'ok' | 'failed' | 'denied';
  error: string | null;
  output: string | null;
}

export interface TranscriptBlowout {
  stepIndex: number;
  at: number;
  tokensBefore: number | null;
  tokensAfter: number | null;
}

export interface TranscriptEdit {
  stepIndex: number;
  toolIndex: number;
  at: number;
  path: string;
}

export interface TranscriptModelError {
  stepIndex: number;
  at: number;
  category: string;
  message: string;
}

/** Parsed summary of one transcript.jsonl file. */
export interface ParsedTranscript {
  startedAt: number | null;
  lastActivityAt: number | null;
  firstUserPrompt: string | null;
  firstSystemPrompt: string | null;
  lastAssistantText: string | null;
  model: string | null;
  effort: string | null;
  contextTokens: number | null;
  usageByModel: ModelUsage[];
  turns: TranscriptTurn[];
  requests: TranscriptRequest[];
  tools: TranscriptToolCall[];
  blowouts: TranscriptBlowout[];
  edits: TranscriptEdit[];
  plan: Plan | null;
  toolCounts: Record<string, number>;
  lastTool: string | null;
  toolOpen: boolean;
  consecutiveToolFailures: number;
  lastToolFailure: TranscriptToolCall | null;
  lastModelError: TranscriptModelError | null;
  activity: ActivityEntry[];
  lastStepType: string | null;
  lastStepStatus: string | null;
}

export interface SubagentSnapshot {
  id: string;
  parentId: string;
  descriptor: SubagentDescriptor | null;
  summary: SummaryRow | null;
  transcript: ParsedTranscript | null;
}

export type AntigravitySurface = 'ide' | 'poly' | 'terminal';

export interface SessionSnapshot {
  summary: SummaryRow;
  active: boolean;
  surface: AntigravitySurface;
  transcript: ParsedTranscript | null;
  subagents: SubagentSnapshot[];
}

// ---- Pure parsing helpers -------------------------------------------------------------------------------

const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/i;
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file']);
const SHELL_TOOLS = new Set(['run_command', 'send_command_input']);

export const isShellTool = (name: string): boolean => SHELL_TOOLS.has(name);

/** Parses SQLite datetime strings ("2026-12-04 18:18:31.805804+00:00"), ISO timestamps, or epoch numbers into ms. */
export function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('0001-')) return null;
  // SQLite stores Go/Python datetimes with a space instead of 'T'.
  const iso = /^\d{4}-\d{2}-\d{2} /.test(trimmed) ? `${trimmed.slice(0, 10)}T${trimmed.slice(11)}` : trimmed;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Converts a file:// URI or plain filesystem path into a local path; returns null if invalid. */
export function uriToPath(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed.startsWith('/') ? trimmed : null;
}

/** Parses Antigravity's `workspace_uris` column (JSON array of file:// URIs) into URIs and primary cwd. */
export function parseWorkspaceUris(raw: unknown): { uris: string[]; cwd: string } {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) list = parsed;
      } catch {
        list = [];
      }
    } else {
      list = [trimmed];
    }
  }
  const uris = list.filter((u): u is string => typeof u === 'string' && u.trim() !== '');
  let cwd = '';
  for (const uri of uris) {
    const local = uriToPath(uri);
    if (local) {
      cwd = local;
      break;
    }
  }
  return { uris, cwd };
}

/** Splits an Antigravity model ID into base model (for LiteLLM pricing / ModelChip) and effort suffix (`gemini-2.5-pro-xhigh` -> `{ model: 'gemini-2.5-pro', effort: 'xhigh' }`). */
export function splitModelEffort(raw: string | null): { model: string | null; effort: string | null } {
  if (!raw) return { model: null, effort: null };
  const trimmed = raw.trim();
  if (!trimmed) return { model: null, effort: null };
  const m = EFFORT_SUFFIX.exec(trimmed);
  if (!m?.[1]) return { model: trimmed, effort: null };
  const base = trimmed.slice(0, m.index);
  return { model: base || trimmed, effort: m[1].toLowerCase() };
}

/** Extracts an effort level from a model ID suffix (`gemini-2.5-pro-xhigh` -> `xhigh`), else null. */
export const effortFromModel = (model: string | null): string | null => splitModelEffort(model).effort;

/** Normalizes Antigravity's PascalCase tool args (`CommandLine`, `Path`, `TargetFile`) so `summarizeCall` picks the primary argument. */
export function summarizeAntigravityCall(tool: string, args: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = { ...args };
  if (normalized.command == null && args.CommandLine != null) normalized.command = args.CommandLine;
  if (normalized.path == null) {
    if (args.Path != null) normalized.path = args.Path;
    else if (args.TargetFile != null) normalized.path = args.TargetFile;
  }
  return summarizeCall(tool, normalized);
}

/** Returns true for Antigravity SDK/hook system injections (`SYSTEM_SDK`, `SessionStart` hooks, or `<SYSTEM_MESSAGE>` boilerplate without a `[Message]` payload). */
export function isSystemHookMessage(source: string, content: string | null): boolean {
  if (source === 'SYSTEM_SDK') return true;
  if (!content) return false;
  if (/injected by a SessionStart hook/i.test(content)) return true;
  if (/^\s*(?:The following is a )?<SYSTEM_MESSAGE>/i.test(content) && !/\[Message\]/.test(content)) return true;
  return false;
}

/** Unwraps Antigravity transcript tool_call args, where string/JSON values are often JSON-encoded strings. */
export function unwrapToolArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')) || trimmed === 'true' || trimmed === 'false' || /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        try {
          out[k] = JSON.parse(trimmed) as unknown;
          continue;
        } catch {
          // keep original string
        }
      }
    }
    out[k] = v;
  }
  return out;
}

/** Strips Antigravity's XML prompt wrappers (`<USER_REQUEST>`, `<poly-note>...</poly-note>`) for readable titles/excerpts. */
export function cleanPromptText(raw: string): string {
  let s = raw.trim();
  if (isSystemHookMessage('', s)) return '';
  s = s.replace(/^<USER_REQUEST>\s*/i, '').replace(/\s*<\/USER_REQUEST>$/i, '').trim();
  s = s.replace(/^<poly-note>[\s\S]*?<\/poly-note>\s*/i, '').trim();
  // Subagent initial message boilerplate: "[Message] ... content=<actual prompt>"
  const msgContent = /^The following is a <SYSTEM_MESSAGE>[\s\S]*?\[Message\][^\n]*?content=([\s\S]*)$/.exec(s);
  if (msgContent?.[1]) s = msgContent[1].replace(/\s*<\/SYSTEM_MESSAGE>$/i, '').trim();
  return s;
}

/** Extracts the file path targeted by an Antigravity edit/write tool call, only when it is an absolute path. */
function editedPathOf(tool: string, args: Record<string, unknown>): string | null {
  if (!EDIT_TOOLS.has(tool)) return null;
  for (const key of ['Path', 'TargetFile', 'path', 'file_path']) {
    const val = args[key];
    if (typeof val === 'string' && val.startsWith('/')) return val;
  }
  return null;
}

/** Parses Antigravity's `update_steps` call into a SITREP Plan. */
function planFromUpdateSteps(args: Record<string, unknown>): Plan | null {
  const rawSteps = args.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
  const steps: PlanStep[] = [];
  for (let i = 0; i < rawSteps.length && steps.length < LIMITS.planSteps; i++) {
    const entry = rawSteps[i];
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    if (!title) continue;
    const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : 'pending';
    const state: PlanStep['state'] =
      rawStatus === 'in_progress' ? 'active' : rawStatus === 'done' || rawStatus === 'skipped' ? 'done' : rawStatus === 'failed' ? 'blocked' : 'pending';
    steps.push({
      id: `step-${String(i + 1)}`,
      text: clip(title, LIMITS.text),
      activeText: null,
      state,
      ownerAgentId: null,
      ownerLabel: null,
    });
  }
  return steps.length > 0 ? { title: null, source: 'antigravity-plan', steps } : null;
}

/** Parses a `Completed At: <ISO>` header line from a GENERIC tool result step when present. */
function completedAtOf(content: string | null): number | null {
  if (!content) return null;
  const m = /^Completed At:\s*(\S+)/m.exec(content.slice(0, 240));
  return m?.[1] ? parseTimestamp(m[1]) : null;
}

/** Strips the `Created At:` / `Completed At:` header lines from a GENERIC step's output text. */
function stripStepHeader(content: string): string {
  return content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/, '');
}

const numOrZero = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

/** Parses an Antigravity `transcript.jsonl` string into structured metrics, tool calls, plan, events and activity. */
export function parseTranscript(content: string, capture: CaptureLevel): ParsedTranscript {
  let startedAt: number | null = null;
  let lastActivityAt: number | null = null;
  let firstUserPrompt: string | null = null;
  let firstSystemPrompt: string | null = null;
  let lastAssistantText: string | null = null;
  let model: string | null = null;
  let effort: string | null = null;
  let contextTokens: number | null = null;
  let plan: Plan | null = null;
  let lastTool: string | null = null;
  let consecutiveToolFailures = 0;
  let lastToolFailure: TranscriptToolCall | null = null;
  let lastModelError: TranscriptModelError | null = null;
  let lastStepType: string | null = null;
  let lastStepStatus: string | null = null;

  const usageMap = new Map<string, ModelUsage>();
  const turns: TranscriptTurn[] = [];
  const requests: TranscriptRequest[] = [];
  const tools: TranscriptToolCall[] = [];
  const blowouts: TranscriptBlowout[] = [];
  const edits: TranscriptEdit[] = [];
  const toolCounts: Record<string, number> = {};
  const activity: ActivityEntry[] = [];

  const pushActivity = (entry: ActivityEntry) => {
    activity.push(entry);
    if (activity.length > LIMITS.activityEntries) activity.shift();
  };

  const addUsage = (m: string, input: number, output: number, cacheRead: number, cacheWrite: number) => {
    if (input + output + cacheRead + cacheWrite <= 0) return;
    const promptTotal = input + cacheRead + cacheWrite;
    const tier = promptTotal > longLine(m) ? 'long' : 'std';
    const key = `${m}\u0000${tier}`;
    const existing = usageMap.get(key) ?? {
      model: clip(m, LIMITS.short),
      tier,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
    };
    existing.tokens.input += input;
    existing.tokens.output += output;
    existing.tokens.cacheRead += cacheRead;
    existing.tokens.cacheWrite += cacheWrite;
    usageMap.set(key, existing);
  };

  // Pending tool calls declared in the most recent PLANNER_RESPONSE, matched in order to subsequent GENERIC steps.
  let pendingTools: { plannerStep: number; index: number; name: string; args: Record<string, unknown>; argsJson: string; startedAt: number; activityEntry: ActivityEntry }[] = [];
  let runningGenericOpen = false;

  const lines = content.split('\n');
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]?.trim();
    if (!line) continue;
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      rec = parsed as Record<string, unknown>;
    } catch {
      continue; // Tolerate partial/truncated last line during concurrent writes.
    }

    const stepIndex = typeof rec.step_index === 'number' && Number.isInteger(rec.step_index) ? rec.step_index : lineIdx;
    const source = typeof rec.source === 'string' ? rec.source : '';
    const type = typeof rec.type === 'string' ? rec.type : '';
    const status = typeof rec.status === 'string' ? rec.status : '';
    const at: number = parseTimestamp(rec.created_at) ?? lastActivityAt ?? 0;
    if (at > 0) {
      if (startedAt === null || at < startedAt) startedAt = at;
      if (lastActivityAt === null || at > lastActivityAt) lastActivityAt = at;
    }
    lastStepType = type || lastStepType;
    lastStepStatus = status || lastStepStatus;

    const rawContent = typeof rec.content === 'string' ? rec.content : null;

    if (type === 'USER_INPUT') {
      if (source === 'SYSTEM_SDK' || source === 'SYSTEM' || isSystemHookMessage(source, rawContent)) continue;
      pendingTools = [];
      runningGenericOpen = false;
      const cleaned = rawContent ? cleanPromptText(rawContent) : null;
      if (cleaned && firstUserPrompt === null) firstUserPrompt = cleaned;
      turns.push({ stepIndex, at, prompt: capture === 'full' && rawContent ? rawText(rawContent) : null });
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      if (rawContent && firstSystemPrompt === null && !isSystemHookMessage(source, rawContent)) {
        const cleaned = cleanPromptText(rawContent);
        if (cleaned) firstSystemPrompt = cleaned;
      }
      continue;
    }

    if (type === 'CHECKPOINT') {
      const input = numOrZero(rec.input_tokens);
      const output = numOrZero(rec.output_tokens);
      const cacheRead = numOrZero(rec.cache_read_tokens);
      const cacheWrite = numOrZero(rec.cache_write_tokens);
      const rawStepModel = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : null;
      const stepModel: string | null = rawStepModel ? splitModelEffort(rawStepModel).model : model;
      if (stepModel) addUsage(stepModel, input, output, cacheRead, cacheWrite);
      const tokensBefore = input + cacheRead > 0 ? input + cacheRead : contextTokens;
      blowouts.push({ stepIndex, at, tokensBefore, tokensAfter: null });
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      // Starting a new model response means any previous batch of tool calls is no longer open.
      pendingTools = [];
      runningGenericOpen = false;
      const rawStepModel = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : null;
      const split: { model: string | null; effort: string | null } = rawStepModel ? splitModelEffort(rawStepModel) : { model, effort };
      const stepModel: string | null = split.model;
      const stepEffort: string | null = rawStepModel ? split.effort : effort;
      if (stepModel) {
        model = stepModel;
        effort = stepEffort;
      }
      const input = numOrZero(rec.input_tokens);
      const output = numOrZero(rec.output_tokens);
      const cacheRead = numOrZero(rec.cache_read_tokens);
      const cacheWrite = numOrZero(rec.cache_write_tokens);
      if (stepModel) addUsage(stepModel, input, output, cacheRead, cacheWrite);
      if (input + cacheRead > 0) contextTokens = input + cacheRead;

      const rawThinking = typeof rec.thinking === 'string' ? rec.thinking : null;
      const errText = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : null;
      const rawCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];

      requests.push({
        stepIndex,
        at,
        model: stepModel,
        effort: stepEffort,
        input,
        output,
        cacheRead,
        cacheWrite,
        text: capture === 'full' && rawContent ? rawText(rawContent) : null,
        thinking: capture === 'full' && rawThinking ? rawText(rawThinking) : null,
        status,
        error: errText,
        toolCount: rawCalls.length,
      });

      if (status === 'ERROR' || errText) {
        lastModelError = {
          stepIndex,
          at,
          category: errText ? clip(errText.split('\n')[0] ?? 'model_error', 80) : 'model_error',
          message: errText ?? 'planner response failed',
        };
      } else if (status === 'DONE') {
        lastModelError = null;
      }

      if (rawContent && rawContent.trim()) {
        lastAssistantText = rawContent.trim();
        pushActivity({ at, kind: 'text', text: activityText(rawContent) });
      }

      for (let i = 0; i < rawCalls.length; i++) {
        const entry = rawCalls[i];
        if (!entry || typeof entry !== 'object') continue;
        const callObj = entry as Record<string, unknown>;
        const name = typeof callObj.name === 'string' && callObj.name.trim() ? callObj.name.trim() : '';
        if (!name) continue;
        const args = unwrapToolArgs(callObj.args);
        const argsJson = JSON.stringify(args);
        if (name === 'update_steps') {
          const parsedPlan = planFromUpdateSteps(args);
          if (parsedPlan) plan = parsedPlan;
        }
        const editPath = editedPathOf(name, args);
        if (editPath) edits.push({ stepIndex, toolIndex: i, at, path: editPath });

        const act: ActivityEntry = {
          at,
          kind: 'tool',
          id: `${String(stepIndex)}:${String(i)}`,
          text: summarizeAntigravityCall(name, args),
        };
        const shellCmd = typeof args.CommandLine === 'string' ? args.CommandLine : typeof args.command === 'string' ? args.command : '';
        if (isShellTool(name) && shellCmd.trim()) {
          act.command = clip(shellCmd, 20_000);
          if (shellCmd.length > 20_000) act.commandCut = true;
        }
        pushActivity(act);
        pendingTools.push({ plannerStep: stepIndex, index: i, name, args, argsJson, startedAt: at, activityEntry: act });
      }
      continue;
    }

    if (type === 'GENERIC') {
      const next = pendingTools.shift();
      const errText = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : null;
      const completedAt = status === 'RUNNING' ? null : (completedAtOf(rawContent) ?? (at > 0 ? at : null));
      if (completedAt && (lastActivityAt === null || completedAt > lastActivityAt)) lastActivityAt = completedAt;

      // Stay open when any sibling parallel tool is still RUNNING; only a new PLANNER_RESPONSE or USER_INPUT clears it.
      if (status === 'RUNNING') runningGenericOpen = true;

      if (!next) continue;

      const toolStatus: TranscriptToolCall['status'] =
        status === 'RUNNING'
          ? 'running'
          : status === 'ERROR' || status === 'CANCELED'
            ? /denied permission|user denied/i.test(errText ?? rawContent ?? '')
              ? 'denied'
              : 'failed'
            : 'ok';

      lastTool = next.name;
      toolCounts[next.name] = (toolCounts[next.name] ?? 0) + 1;

      if (toolStatus === 'failed' || toolStatus === 'denied') {
        consecutiveToolFailures += 1;
        next.activityEntry.done = true;
        next.activityEntry.failed = true;
      } else if (toolStatus === 'ok') {
        consecutiveToolFailures = 0;
        next.activityEntry.done = true;
      }

      const callRecord: TranscriptToolCall = {
        plannerStep: next.plannerStep,
        index: next.index,
        name: next.name,
        args: next.args,
        argsJson: next.argsJson,
        startedAt: next.startedAt || at,
        completedAt,
        status: toolStatus,
        error:
          errText ??
          (toolStatus === 'failed' || toolStatus === 'denied'
            ? rawContent
              ? stripStepHeader(rawContent).trim().slice(0, 400)
              : status === 'CANCELED'
                ? 'tool canceled'
                : 'tool failed'
            : null),
        output: capture === 'full' && rawContent ? rawText(stripStepHeader(rawContent)) : null,
      };
      tools.push(callRecord);
      if (toolStatus === 'failed' || toolStatus === 'denied') lastToolFailure = callRecord;
    }
  }

  // If the last PLANNER_RESPONSE queued tool calls that have not received GENERIC results yet, they are still open.
  const toolOpen = runningGenericOpen || pendingTools.length > 0;
  for (const openCall of pendingTools) {
    lastTool = openCall.name;
  }

  return {
    startedAt,
    lastActivityAt,
    firstUserPrompt,
    firstSystemPrompt,
    lastAssistantText,
    model,
    effort,
    contextTokens,
    usageByModel: [...usageMap.values()].slice(0, LIMITS.usageModels),
    turns,
    requests,
    tools,
    blowouts,
    edits,
    plan,
    toolCounts,
    lastTool,
    toolOpen,
    consecutiveToolFailures,
    lastToolFailure,
    lastModelError,
    activity,
    lastStepType,
    lastStepStatus,
  };
}

// ---- Poly surface detection (mtime + size cached) -------------------------------------------------------

interface PolyCacheEntry {
  mtimeMs: number;
  size: number;
  ids: Set<string>;
}

/** Reads `~/.poly/chats/*.jsonl` (or `$POLY_DATA/chats/*.jsonl`) read-only to identify Antigravity sessions hosted by Poly. */
export class PolySessionIndex {
  private readonly cache = new Map<string, PolyCacheEntry>();
  private allIds = new Set<string>();
  private lastScanAt = 0;

  constructor(private readonly polyDir: string) {}

  /** Returns the set of Antigravity conversation IDs referenced in local Poly chat files; empty when Poly is absent. */
  sessionIds(now = Date.now()): ReadonlySet<string> {
    if (now - this.lastScanAt < 2000 && this.lastScanAt > 0) return this.allIds;
    this.lastScanAt = now;
    const chatsDir = path.join(this.polyDir, 'chats');
    let files: string[];
    try {
      files = fs.readdirSync(chatsDir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      this.cache.clear();
      this.allIds = new Set();
      return this.allIds;
    }

    const present = new Set(files);
    let dirty = false;
    for (const file of this.cache.keys()) {
      if (!present.has(file)) {
        this.cache.delete(file);
        dirty = true;
      }
    }

    for (const file of files) {
      const full = path.join(chatsDir, file);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      const prev = this.cache.get(file);
      if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue;
      dirty = true;
      const ids = new Set<string>();
      try {
        const raw = fs.readFileSync(full, 'utf8');
        if (raw.includes('antigravity')) {
          for (const line of raw.split('\n')) {
            if (!line || !line.includes('antigravity')) continue;
            try {
              const obj = JSON.parse(line) as Record<string, unknown>;
              if (obj.agent !== 'antigravity') continue;
              if (obj.type === 'session' && typeof obj.id === 'string' && obj.id.trim()) ids.add(obj.id.trim());
              else if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) ids.add(obj.sessionId.trim());
              else if (typeof obj.conversationId === 'string' && obj.conversationId.trim()) ids.add(obj.conversationId.trim());
            } catch {
              // skip malformed line
            }
          }
        }
      } catch {
        // file disappeared or unreadable
      }
      this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ids });
    }

    if (dirty) {
      const merged = new Set<string>();
      for (const entry of this.cache.values()) for (const id of entry.ids) merged.add(id);
      this.allIds = merged;
    }
    return this.allIds;
  }
}

// ---- SQLite + filesystem reader -------------------------------------------------------------------------

const SELECT_SUMMARIES = `
SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
       status, source, project_id, agent_name, parent_conversation_id, nesting_depth,
       not_fully_idle, killed, last_user_input_time, app_data_dir
  FROM conversation_summaries`;

const SELECT_PARENTS = `SELECT conversation_id, parent_id FROM conversation_parents`;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
const bool = (v: unknown): boolean => v === 1 || v === true || v === '1' || v === 'true';

interface TranscriptCacheEntry {
  mtimeMs: number;
  size: number;
  capture: CaptureLevel;
  parsed: ParsedTranscript;
}

interface SubagentCacheEntry {
  mtimeMs: number;
  size: number;
  descriptor: SubagentDescriptor | null;
}

export interface ReaderOptions {
  cliDir: string;
  ideDir: string;
  polyDir: string;
  capture: CaptureLevel;
}

/** Reads Antigravity's SQLite summary store, cached transcript.jsonl files, subagent JSON descriptors, IDE fallback brain dirs, and Poly chat refs. */
export class AntigravityReader {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private stmtSummaries: StatementSync | null = null;
  private stmtParents: StatementSync | null = null;
  private hasParentsTable: boolean | null = null;
  private readonly transcriptCache = new Map<string, TranscriptCacheEntry>();
  private readonly subagentCache = new Map<string, SubagentCacheEntry>();
  private readonly polyIndex: PolySessionIndex;

  constructor(private readonly opts: ReaderOptions) {
    this.dbPath = path.join(opts.cliDir, 'conversation_summaries.db');
    this.polyIndex = new PolySessionIndex(opts.polyDir);
  }

  /** Closes the read-only SQLite handle so the next pass opens it afresh after an error or DB replacement. */
  reset(): void {
    this.stmtSummaries = null;
    this.stmtParents = null;
    this.hasParentsTable = null;
    try {
      this.db?.close();
    } catch {
      // already closed
    }
    this.db = null;
  }

  private openDb(): DatabaseSync | null {
    if (this.db) return this.db;
    if (!fs.existsSync(this.dbPath)) return null;
    const db = new SqliteDatabase(this.dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000');
      const stmtSummaries = db.prepare(SELECT_SUMMARIES);
      const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_parents'").get();
      const hasParentsTable = Boolean(tbl);
      const stmtParents = hasParentsTable ? db.prepare(SELECT_PARENTS) : null;
      this.db = db;
      this.stmtSummaries = stmtSummaries;
      this.hasParentsTable = hasParentsTable;
      this.stmtParents = stmtParents;
      return db;
    } catch (err) {
      try {
        db.close();
      } catch {
        // ignore close failure after partial open
      }
      throw err;
    }
  }

  /** Reads every row from conversation_summaries.db, or empty when the DB does not exist yet. */
  private readDbRows(): { rows: SummaryRow[]; parentMap: Map<string, string> } {
    const db = this.openDb();
    if (!db || !this.stmtSummaries) return { rows: [], parentMap: new Map() };
    const parentMap = new Map<string, string>();
    if (this.hasParentsTable && this.stmtParents) {
      for (const r of this.stmtParents.all() as Record<string, unknown>[]) {
        const cid = str(r.conversation_id);
        const pid = str(r.parent_id);
        if (cid && pid) parentMap.set(cid, pid);
      }
    }
    const rows: SummaryRow[] = [];
    for (const r of this.stmtSummaries.all() as Record<string, unknown>[]) {
      const conversationId = str(r.conversation_id);
      if (!conversationId) continue;
      const lastModifiedAt = parseTimestamp(r.last_modified_time) ?? 0;
      const { uris, cwd } = parseWorkspaceUris(r.workspace_uris);
      const parentConversationId = str(r.parent_conversation_id) || parentMap.get(conversationId) || '';
      rows.push({
        conversationId,
        title: str(r.title),
        preview: str(r.preview),
        stepCount: int(r.step_count),
        lastModifiedAt,
        workspaceUris: uris,
        cwd,
        status: str(r.status),
        source: str(r.source),
        projectId: str(r.project_id),
        agentName: str(r.agent_name),
        parentConversationId,
        nestingDepth: int(r.nesting_depth),
        notFullyIdle: bool(r.not_fully_idle),
        killed: bool(r.killed),
        lastUserInputAt: parseTimestamp(r.last_user_input_time),
        appDataDir: str(r.app_data_dir) || 'antigravity-cli',
        fromIdeFallback: false,
      });
    }
    return { rows, parentMap };
  }

  /** Scans ~/.gemini/antigravity/brain/<id>/ for desktop IDE sessions that have no row in the CLI SQLite DB. */
  private readIdeFallbackRows(existingIds: { has(id: string): boolean }, since: number, followed: ReadonlySet<string>): SummaryRow[] {
    const brainDir = path.join(this.opts.ideDir, 'brain');
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const childIds = new Set<string>();
    const candidates: { id: string; dirPath: string; hasSystemGenerated: boolean; metadataFiles: string[] }[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      if (id.startsWith('.') || id === 'tempmediaStorage') continue;
      const dirPath = path.join(brainDir, id);
      let children: string[];
      try {
        children = fs.readdirSync(dirPath);
      } catch {
        continue;
      }
      const hasSystemGenerated = children.includes('.system_generated');
      const metadataFiles = children.filter((name) => name.endsWith('.metadata.json'));
      if (!hasSystemGenerated && metadataFiles.length === 0) continue;

      if (hasSystemGenerated) {
        const subDir = path.join(dirPath, '.system_generated', 'subagents');
        for (const desc of this.readSubagentDescriptorsInDir(subDir)) {
          if (desc.conversationId && desc.conversationId !== id) childIds.add(desc.conversationId);
        }
      }
      if (!existingIds.has(id)) {
        candidates.push({ id, dirPath, hasSystemGenerated, metadataFiles });
      }
    }

    const out: SummaryRow[] = [];
    for (const { id, dirPath, hasSystemGenerated, metadataFiles } of candidates) {
      if (childIds.has(id)) continue;
      const transcriptPath = path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl');
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(dirPath).mtimeMs;
        if (hasSystemGenerated && fs.existsSync(transcriptPath)) {
          mtimeMs = Math.max(mtimeMs, fs.statSync(transcriptPath).mtimeMs);
        }
      } catch {
        continue;
      }
      if (mtimeMs < since && !followed.has(id)) continue;

      let title = '';
      const orderedMeta = [
        ...['task.md.metadata.json', 'implementation_plan.md.metadata.json'].filter((f) => metadataFiles.includes(f)),
        ...metadataFiles.filter((f) => f !== 'task.md.metadata.json' && f !== 'implementation_plan.md.metadata.json').sort(),
      ];
      for (const metaFile of orderedMeta) {
        const metaPath = path.join(dirPath, metaFile);
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { summary?: unknown; title?: unknown };
          if (typeof meta.title === 'string' && meta.title.trim()) {
            title = meta.title.trim();
            break;
          }
          if (typeof meta.summary === 'string' && meta.summary.trim()) {
            title = meta.summary.trim().split('\n')[0] ?? '';
            break;
          }
        } catch {
          // ignore unreadable metadata
        }
      }

      out.push({
        conversationId: id,
        title,
        preview: '',
        stepCount: 0,
        lastModifiedAt: Math.round(mtimeMs),
        workspaceUris: [],
        cwd: '',
        status: 'CASCADE_RUN_STATUS_IDLE',
        source: 'ide',
        projectId: '',
        agentName: '',
        parentConversationId: '',
        nestingDepth: 0,
        notFullyIdle: false,
        killed: false,
        lastUserInputAt: null,
        appDataDir: 'antigravity',
        fromIdeFallback: true,
      });
    }
    return out;
  }

  /** Reads and caches a conversation's transcript.jsonl, re-parsing ONLY when mtimeMs or size changes. */
  readTranscript(conversationId: string, appDataDir: string): ParsedTranscript | null {
    const candidates =
      appDataDir === 'antigravity'
        ? [path.join(this.opts.ideDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'), path.join(this.opts.cliDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')]
        : [path.join(this.opts.cliDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'), path.join(this.opts.ideDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')];

    for (const file of candidates) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const cached = this.transcriptCache.get(file);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.capture === this.opts.capture) {
        return cached.parsed;
      }
      try {
        const text = fs.readFileSync(file, 'utf8');
        const parsed = parseTranscript(text, this.opts.capture);
        this.transcriptCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, capture: this.opts.capture, parsed });
        if (this.transcriptCache.size > 500) {
          const oldest = this.transcriptCache.keys().next().value;
          if (oldest !== undefined) this.transcriptCache.delete(oldest);
        }
        return parsed;
      } catch {
        continue;
      }
    }
    return null;
  }

  /** Reads every `.json` subagent descriptor in one directory, cached by mtimeMs + size. */
  private readSubagentDescriptorsInDir(dir: string): SubagentDescriptor[] {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const out: SubagentDescriptor[] = [];
    for (const file of files) {
      const full = path.join(dir, file);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      let desc: SubagentDescriptor | null;
      const cached = this.subagentCache.get(full);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        desc = cached.descriptor;
      } else {
        desc = null;
        try {
          const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
          const cid = str(raw.conversationId) || file.replace(/\.json$/, '');
          const d = (raw.subagentDescriptor && typeof raw.subagentDescriptor === 'object' ? raw.subagentDescriptor : {}) as Record<string, unknown>;
          const { uris } = parseWorkspaceUris(raw.workspaceUris);
          if (cid) {
            desc = {
              conversationId: cid,
              typeName: str(d.typeName) || 'subagent',
              role: str(d.role),
              state: str(raw.state),
              spawnStepIndex: typeof raw.spawnStepIndex === 'number' && Number.isFinite(raw.spawnStepIndex) ? raw.spawnStepIndex : null,
              workspaceUris: uris,
            };
          }
        } catch {
          desc = null;
        }
        this.subagentCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, descriptor: desc });
        if (this.subagentCache.size > 1000) {
          const oldest = this.subagentCache.keys().next().value;
          if (oldest !== undefined) this.subagentCache.delete(oldest);
        }
      }
      if (desc) out.push(desc);
    }
    return out;
  }

  /** Reads `.system_generated/subagents/*.json` under a conversation's brain dir, cached by mtimeMs + size. */
  private readSubagentDescriptors(parentId: string, appDataDir: string): SubagentDescriptor[] {
    const dirs =
      appDataDir === 'antigravity'
        ? [path.join(this.opts.ideDir, 'brain', parentId, '.system_generated', 'subagents'), path.join(this.opts.cliDir, 'brain', parentId, '.system_generated', 'subagents')]
        : [path.join(this.opts.cliDir, 'brain', parentId, '.system_generated', 'subagents'), path.join(this.opts.ideDir, 'brain', parentId, '.system_generated', 'subagents')];

    const out: SubagentDescriptor[] = [];
    const seen = new Set<string>();
    for (const dir of dirs) {
      for (const desc of this.readSubagentDescriptorsInDir(dir)) {
        if (!seen.has(desc.conversationId)) {
          seen.add(desc.conversationId);
          out.push(desc);
        }
      }
    }
    return out;
  }

  /** Collects every descendant subagent of `rootId` (from descriptor files and SQLite child rows), cycle-safe. */
  private collectSubagents(rootId: string, rootAppDataDir: string, byId: ReadonlyMap<string, SummaryRow>, byParent: ReadonlyMap<string, SummaryRow[]>): SubagentSnapshot[] {
    const snapshots: SubagentSnapshot[] = [];
    const visited = new Set<string>([rootId]);
    const queue: { parentId: string; appDataDir: string }[] = [{ parentId: rootId, appDataDir: rootAppDataDir }];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const descriptors = new Map<string, SubagentDescriptor>();
      for (const d of this.readSubagentDescriptors(current.parentId, current.appDataDir)) {
        descriptors.set(d.conversationId, d);
      }
      const childIds = new Set<string>(descriptors.keys());
      for (const row of byParent.get(current.parentId) ?? []) childIds.add(row.conversationId);

      for (const childId of childIds) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        const summary = byId.get(childId) ?? null;
        const descriptor = descriptors.get(childId) ?? null;
        const appDataDir = summary?.appDataDir || current.appDataDir;
        const transcript = this.readTranscript(childId, appDataDir);
        snapshots.push({ id: childId, parentId: current.parentId, descriptor, summary, transcript });
        queue.push({ parentId: childId, appDataDir });
      }
    }
    return snapshots;
  }

  /** Reads active, recent (`since`), and `followed` Antigravity root sessions with their transcripts and subagents. */
  readSessions(since: number, followed: readonly string[], activeSince = since, now = Date.now()): SessionSnapshot[] {
    const followedSet = new Set(followed);
    const { rows } = this.readDbRows();
    const byId = new Map<string, SummaryRow>();
    const byParent = new Map<string, SummaryRow[]>();
    const roots: SummaryRow[] = [];

    for (const row of rows) {
      byId.set(row.conversationId, row);
      if (row.parentConversationId || row.nestingDepth > 0) {
        if (row.parentConversationId) {
          const list = byParent.get(row.parentConversationId) ?? [];
          list.push(row);
          byParent.set(row.parentConversationId, list);
        }
      } else {
        roots.push(row);
      }
    }

    for (const fallback of this.readIdeFallbackRows(byId, since, followedSet)) {
      byId.set(fallback.conversationId, fallback);
      roots.push(fallback);
    }

    const polyIds = this.polyIndex.sessionIds(now);
    const snapshots: SessionSnapshot[] = [];

    for (const summary of roots) {
      const isRunning = summary.status === 'CASCADE_RUN_STATUS_RUNNING' || summary.notFullyIdle;
      const inWindow = !summary.killed && summary.lastModifiedAt >= since;
      if (!isRunning && !inWindow && !followedSet.has(summary.conversationId)) continue;

      const transcript = this.readTranscript(summary.conversationId, summary.appDataDir);
      const subagents = this.collectSubagents(summary.conversationId, summary.appDataDir, byId, byParent);
      const anySubRunning = subagents.some((sub) =>
        sub.summary ? sub.summary.status === 'CASCADE_RUN_STATUS_RUNNING' || sub.summary.notFullyIdle : Boolean(sub.transcript?.toolOpen),
      );
      const latestAt = Math.max(
        summary.lastModifiedAt,
        transcript?.lastActivityAt ?? 0,
        ...subagents.map((s) => Math.max(s.summary?.lastModifiedAt ?? 0, s.transcript?.lastActivityAt ?? 0)),
      );
      const active =
        !summary.killed &&
        (isRunning || anySubRunning || (summary.fromIdeFallback && Boolean(transcript?.toolOpen)) || latestAt >= activeSince);

      const surface: AntigravitySurface =
        summary.appDataDir === 'antigravity' ? 'ide' : polyIds.has(summary.conversationId) ? 'poly' : 'terminal';

      snapshots.push({ summary, active, surface, transcript, subagents });
    }

    return snapshots;
  }

  /** Exposed for unit tests to inspect cache behavior. */
  get transcriptCacheSize(): number {
    return this.transcriptCache.size;
  }
}

/** Reads `agy --version` once at startup (2 s timeout); returns null when `agy` is unavailable. */
export function detectAgyVersion(agyBin = 'agy'): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(agyBin, ['--version'], { timeout: 2000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      const match = /\d+\.\d+\.\d+/.exec(String(stdout ?? ''));
      resolve(match?.[0] ?? null);
    });
  });
}
