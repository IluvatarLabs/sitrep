// In-memory state machine for Antigravity conversations on this machine, combining:
// 1. Hook spool records (`antigravity-hook.mjs` -> `~/.sitrep/antigravity-hooks.jsonl`) for live state, tool calls, plans,
//    asks, edits, and subagent parent/root links;
// 2. Append-only brain transcripts (`transcript_full.jsonl` / `transcript.jsonl`) for exact per-step token usage, context fill,
//    `run_command` exit codes, model/effort, and full-capture texts;
// 3. Read-only `conversation_summaries.db` (+ `annotations/<id>.pbtxt`) for titles, workspace paths, parent links and `killed`.
//
// Observe-only: never answers or modifies any Antigravity session.
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  callHash,
  errorKey,
  LIMITS,
  MAIN_LOOP,
  reporterOf,
  type ActivityEntry,
  type ActivityEvent,
  type AgentReport,
  type AgentStatus,
  type BackgroundTask,
  type BackgroundWait,
  type ContextFill,
  type Failure,
  type FailureClass,
  type MachineInfo,
  type ModelUsage,
  type PlanStep,
  type Report,
  type RespondInfo,
  type RowText,
  type TokenCounts,
  type TurnEnd,
} from '../../server/src/fleet/protocol.js';
import { capture } from '../../codex-reporter/src/config.js';
import type { GitHeld } from '../../codex-reporter/src/git.js';
import { LIVE_WINDOW_MS } from '../../codex-reporter/src/mapping.js';
import {
  activityText,
  clip,
  clipFreeText,
  countsByTool,
  displayName,
  excerpt,
  joinRaw,
  keptText,
  promptName,
  rawOf,
  rawText,
  shortName,
  type QueuedRow,
} from '../../codex-reporter/src/report.js';
import { hostSurfaceFromPath, SummaryStore, type SummaryRow } from './summaries.js';
import { resolveTranscriptPath, splitModelEffort, TranscriptReader, type TranscriptStep, type TranscriptToolCall } from './transcript.js';

export const PROVIDER = 'antigravity';
export const NAME = reporterOf(PROVIDER);
/** Sessions with no activity for 300 s are marked done (`endReason: 'inactive'`), matching hermes-reporter. */
export const INACTIVE_MS = 300_000;
/** Stop reporting a session 15 s after it transitions to `done`, so the server moves it cleanly to History. */
export const DONE_STOP_MS = 15_000;

const PROCESS_STARTED_AT = Date.now();
const OBSERVE_ONLY: RespondInfo = { level: 'off', accepts: [], limits: ['observe-only'] };
const NO_CONTEXT: ContextFill = { tokens: null, window: null, percent: null };
const EVENTS_KEPT = 500;
const ACTIVITY_KEPT = 20;
const CALLS_KEPT = 500;
const CLOSED_TURNS_KEPT = 50;
const EXCERPT_RAW_MAX = 4000;
const FULL_TEXT_BUDGET = 120_000;
const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

const PLAN_STATE: Readonly<Record<string, PlanStep['state']>> = {
  pending: 'pending',
  in_progress: 'active',
  done: 'done',
  skipped: 'done',
  failed: 'blocked',
};

/** One parsed line from `~/.sitrep/antigravity-hooks.jsonl`. */
export interface HookRecord {
  t: number;
  ev: string;
  cid: string;
  rootCid?: string;
  cwd?: string;
  tp?: string;
  appDir?: string;
  ver?: string;
  m?: string;
  prompt?: string;
  inv?: number;
  steps?: number;
  stepIdx?: number;
  tool?: string;
  tuid?: string;
  sum?: string;
  callHash?: string;
  cmd?: string;
  cmdCut?: boolean;
  filePath?: string;
  plan?: { title: string; status: string }[];
  spawn?: { role?: string; typeName?: string; model?: string; prompt?: string };
  ask?: string;
  err?: string;
  errHash?: string;
  execNum?: number;
  reason?: string;
  fullyIdle?: boolean;
  cont?: boolean;
}

interface HookToolCall {
  tuid: string;
  tool: string;
  stepIdx: number | null;
  turnSeq: number;
  t0: number;
  t1: number | null;
  callHash: string | null;
  hookErr: string | null;
  hookErrHash: string | null;
  outcome: 'ok' | 'failed' | null;
  exit: number | null;
  reconciled: boolean;
  awaitingExit: boolean;
}

interface PendingTranscriptCall extends TranscriptToolCall {
  plannerStep: number;
  at: number;
}

interface PendingSpawn {
  at: number;
  role: string | null;
  typeName: string | null;
  model: string | null;
  prompt: string | null;
  promptRaw: string | null;
  matched: boolean;
}

interface OpenTurn {
  id: string;
  t0: number;
  promptRaw?: string;
  promptMatched: boolean;
}

interface ClosedTurn {
  id: string;
  t0: number;
  t1: number;
  end: TurnEnd;
  backfilled: boolean;
}

interface TranscriptResultCache {
  at: number;
  status: string | null;
  startedAt: number | null;
  completedAt: number | null;
  output: string;
  exitCode: number | null;
  errorBody: string;
}

interface UnmatchedTranscriptResult {
  res: TranscriptResultCache;
  pendingCall: PendingTranscriptCall | null;
}

/** One Antigravity conversation: either a root session or a subagent conversation under a root. */
export interface Conversation {
  id: string;
  rootId: string;
  parentId: string | null;
  cwd: string;
  appDir: string | null;
  preferredTranscript: string | null;
  engineVersion: string | null;
  hostSurface: string | null;
  startedAt: number;
  lastActivityAt: number | null;
  model: string | null;
  effort: string | null;
  contextTokens: number | null;
  /** Per `(tier, model)` cumulative token usage over this conversation's life. */
  usage: Map<string, ModelUsage>;
  plannerSteps: number;
  firstPrompt: string | null;
  firstPromptRaw: string | null;
  lastAnswer: string | null;
  lastAnswerRaw: string | null;
  promptSent: boolean;
  answerSent: boolean;
  /** Subagent metadata from parent's `invoke_subagent` call (when matched). */
  spawnRole: string | null;
  spawnType: string | null;
  spawnModel: string | null;
  spawnPrompt: string | null;
  /** Live execution state. */
  status: 'running' | 'waiting';
  waitReason: 'input' | 'idle' | null;
  waitNote: string | null;
  waitingBackground: boolean;
  /** Timestamp of the `Stop(fullyIdle: false)` that entered background wait, for summary-DB reconciliation. */
  backgroundStopAt: number | null;
  agentStatus: AgentStatus;
  endedAt: number | null;
  failure: Failure | null;
  /** Tool tracking. */
  openTools: Map<string, string>;
  toolCalls: number;
  toolCounts: Map<string, number>;
  lastTool: string | null;
  toolFailures: number;
  /** Incremented on each fully-idle `Stop`, scoping `recomputeToolFailures` to the current turn. */
  turnSeq: number;
  hookCallsById: Map<string, HookToolCall>;
  hookCallsByStep: Map<number, HookToolCall[]>;
  hookCallOrder: HookToolCall[];
  pendingTranscriptCalls: PendingTranscriptCall[];
  unmatchedResultsByStep: Map<number, UnmatchedTranscriptResult>;
  hookEditTimes: Map<string, number>;
  /** Plan from latest `update_steps` call. */
  plan: PlanStep[] | null;
  planAt: number;
  /** Pending `invoke_subagent` calls made by this conversation. */
  pendingSpawns: PendingSpawn[];
  /** Open turn row (root only), plus recently closed hook turns for late `USER_INPUT` prompt backfill. */
  openTurn: OpenTurn | null;
  recentClosedTurns: ClosedTurn[];
  /** Watched live activity feed entries (max 20). */
  activity: ActivityEntry[];
  /** Transcript tail reader, and whether the last drain pass read it without hitting budget. */
  transcript: TranscriptReader;
  drained: boolean;
  /** True once start/spawn event was emitted. */
  announced: boolean;
  /** Timestamp of the earliest hook observed for this conversation (null until a hook arrives). */
  firstHookAt: number | null;
}

/** One root Antigravity session reported to SITREP. */
export interface RootSession extends GitHeld {
  id: string;
  children: Set<string>;
  events: ActivityEvent[];
  rows: QueuedRow[];
  watched: string[];
  doneAt: number | null;
  endReason: string | null;
  /** When a previously `done` root was revived by a fresh hook; prevents stale `summary.killed` from re-ending it. */
  revivedAt: number | null;
  /** True when the session should be reported (active within INACTIVE_MS or saw live events after boot). */
  reportable: boolean;
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function errorHashOf(tool: string, errText: string): string | null {
  const key = errorKey(tool, errText, tool === 'run_command');
  return key === null ? null : sha256(key);
}

function failureClassOf(reason: string | undefined): FailureClass | null {
  switch (reason) {
    case 'ERROR':
      return 'Model API error';
    case 'MAX_TOKEN_BUDGET_EXCEEDED':
      return 'Context window exhausted';
    case 'MAX_INVOCATIONS':
    case 'MAX_FORCED_INVOCATIONS':
      return 'Unknown';
    default:
      return null;
  }
}

function turnEndOf(reason: string | undefined): TurnEnd {
  if (reason === 'USER_CANCELED' || reason === 'TERMINAL_CUSTOM_HOOK') return 'aborted';
  if (failureClassOf(reason) !== null) return 'error';
  return 'answer';
}

function keepMap<K, V>(map: Map<K, V>, key: K, val: V, max = CALLS_KEPT): void {
  map.set(key, val);
  if (map.size > max) map.delete(map.keys().next().value as K);
}

function addTokens(usage: Map<string, ModelUsage>, model: string, tier: ModelUsage['tier'], tokens: TokenCounts): void {
  const key = `${tier}\u0000${model}`;
  let row = usage.get(key);
  if (!row) {
    row = { model, tier, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } };
    usage.set(key, row);
  }
  row.tokens.input += tokens.input;
  row.tokens.output += tokens.output;
  row.tokens.cacheRead += tokens.cacheRead;
  row.tokens.cacheWrite += tokens.cacheWrite;
}

function mergeUsage(convs: readonly Conversation[]): ModelUsage[] {
  const merged = new Map<string, ModelUsage>();
  for (const c of convs) {
    for (const [k, row] of c.usage) {
      let dst = merged.get(k);
      if (!dst) {
        dst = { model: clip(row.model, LIMITS.short), tier: row.tier, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } };
        merged.set(k, dst);
      }
      dst.tokens.input += row.tokens.input;
      dst.tokens.output += row.tokens.output;
      dst.tokens.cacheRead += row.tokens.cacheRead;
      dst.tokens.cacheWrite += row.tokens.cacheWrite;
      dst.tokens.cacheWrite1h += row.tokens.cacheWrite1h;
    }
  }
  return [...merged.values()].slice(0, LIMITS.usageModels);
}

/** Purely computes consecutive failed tool calls in the current turn (`conv.turnSeq`). */
function recomputeToolFailures(conv: Conversation): void {
  let n = 0;
  for (let i = conv.hookCallOrder.length - 1; i >= 0; i--) {
    const c = conv.hookCallOrder[i]!;
    if (c.turnSeq !== conv.turnSeq) break;
    if (c.outcome === null || c.awaitingExit) continue;
    if (c.outcome === 'ok') break;
    if (c.outcome === 'failed') n++;
  }
  conv.toolFailures = n;
}

function capActivityBudgets(r: Report): void {
  let summaryRoom: number = LIMITS.activityChars;
  for (const owner of [r.session, ...r.agents]) {
    if (!owner.activity) continue;
    const size = owner.activity.reduce((sum, e) => sum + e.text.length, 0);
    if (size > summaryRoom) delete owner.activity;
    else {
      summaryRoom -= size;
      owner.activity = owner.activity.map((e) => ({ ...e }));
    }
  }
  let detailRoom: number = LIMITS.activityDetailChars;
  for (const owner of [r.session, ...r.agents]) {
    if (!owner.activity) continue;
    for (let i = owner.activity.length - 1; i >= 0; i--) {
      const e = owner.activity[i]!;
      const size = e.command?.length ?? 0;
      if (size > detailRoom) {
        delete e.command;
        delete e.commandCut;
      } else detailRoom -= size;
    }
  }
}

export class Fleet {
  readonly convs = new Map<string, Conversation>();
  readonly roots = new Map<string, RootSession>();

  constructor(
    readonly summaries: SummaryStore,
    readonly activityFeed: boolean,
  ) {}

  private ensureRoot(id: string): RootSession {
    let root = this.roots.get(id);
    if (!root) {
      root = {
        id,
        children: new Set(),
        events: [],
        rows: [],
        watched: [],
        doneAt: null,
        endReason: null,
        revivedAt: null,
        reportable: false,
        placeCwd: null,
        projectRoot: null,
        repoName: null,
        git: null,
        files: null,
        gitBase: null,
      };
      this.roots.set(id, root);
    }
    return root;
  }

  private ensureConv(id: string, rootId: string, parentId: string | null, at: number): Conversation {
    let conv = this.convs.get(id);
    const root = this.ensureRoot(rootId);
    if (!conv) {
      conv = {
        id,
        rootId,
        parentId: parentId && parentId !== rootId ? parentId : null,
        cwd: '',
        appDir: null,
        preferredTranscript: null,
        engineVersion: null,
        hostSurface: null,
        startedAt: at,
        lastActivityAt: null,
        model: null,
        effort: null,
        contextTokens: null,
        usage: new Map(),
        plannerSteps: 0,
        firstPrompt: null,
        firstPromptRaw: null,
        lastAnswer: null,
        lastAnswerRaw: null,
        promptSent: false,
        answerSent: false,
        spawnRole: null,
        spawnType: null,
        spawnModel: null,
        spawnPrompt: null,
        status: 'running',
        waitReason: null,
        waitNote: null,
        waitingBackground: false,
        backgroundStopAt: null,
        agentStatus: 'running',
        endedAt: null,
        failure: null,
        openTools: new Map(),
        toolCalls: 0,
        toolCounts: new Map(),
        lastTool: null,
        toolFailures: 0,
        turnSeq: 0,
        hookCallsById: new Map(),
        hookCallsByStep: new Map(),
        hookCallOrder: [],
        pendingTranscriptCalls: [],
        unmatchedResultsByStep: new Map(),
        hookEditTimes: new Map(),
        plan: null,
        planAt: 0,
        pendingSpawns: [],
        openTurn: null,
        recentClosedTurns: [],
        activity: [],
        transcript: new TranscriptReader(),
        drained: false,
        announced: false,
        firstHookAt: null,
      };
      this.convs.set(id, conv);
      if (id !== rootId) {
        root.children.add(id);
        this.bindPendingSpawn(conv, at);
      }
    } else if (conv.rootId !== rootId && id !== rootId) {
      // Reparent if summary DB or later hook revealed a parent/root relationship.
      const oldRoot = this.roots.get(conv.rootId);
      if (oldRoot && oldRoot.id === id) {
        const subAgentId = clip(id, LIMITS.id);
        for (const childId of oldRoot.children) {
          if (childId === rootId) continue;
          root.children.add(childId);
          const ch = this.convs.get(childId);
          if (ch) {
            ch.rootId = rootId;
            if (ch.parentId === null) ch.parentId = id;
          }
        }
        if (oldRoot.events.length) {
          for (const e of oldRoot.events) {
            if (e.agentId === null && (e.kind === 'start' || e.kind === 'plan')) continue;
            root.events.push(e.agentId === null ? { ...e, agentId: subAgentId } : e);
          }
          if (root.events.length > EVENTS_KEPT) root.events.splice(0, root.events.length - EVENTS_KEPT);
        }
        if (oldRoot.rows.length) {
          for (const r of oldRoot.rows) {
            if (r.agentId === null && r.kind === 'turn') continue;
            root.rows.push(
              r.agentId === null
                ? { ...r, agentId: subAgentId, id: clip(`${subAgentId}:${r.id}`, LIMITS.id) }
                : r,
            );
          }
          if (root.rows.length > EVENTS_KEPT) root.rows.splice(0, root.rows.length - EVENTS_KEPT);
        }
        if (oldRoot.reportable) root.reportable = true;
        conv.openTurn = null;
        conv.recentClosedTurns = [];
        this.roots.delete(id);
      } else {
        oldRoot?.children.delete(id);
      }
      conv.rootId = rootId;
      conv.parentId = parentId && parentId !== rootId ? parentId : null;
      root.children.add(id);
      this.bindPendingSpawn(conv, at);
    } else if (parentId && parentId !== id && parentId !== conv.rootId && conv.parentId !== parentId) {
      // Nested subagent (depth >= 2): upgrade direct parent once summary DB catches up.
      conv.parentId = parentId;
    }
    return conv;
  }

  /** Evicts a finished or stale root session and all of its child conversations from memory. */
  forget(rootId: string): void {
    const root = this.roots.get(rootId);
    if (root) {
      for (const childId of root.children) this.convs.delete(childId);
      this.roots.delete(rootId);
    }
    this.convs.delete(rootId);
  }

  /** Associates a newly seen child conversation with the parent's most recent unmatched `invoke_subagent` call. */
  private bindPendingSpawn(child: Conversation, at: number): void {
    const parentConv = this.convs.get(child.parentId ?? child.rootId);
    if (!parentConv) return;
    const summary = this.summaries.get(child.id);
    const wanted = summary?.agentName?.toLowerCase() ?? null;
    const candidate =
      parentConv.pendingSpawns.find((p) => !p.matched && wanted && (p.role?.toLowerCase() === wanted || p.typeName?.toLowerCase() === wanted)) ??
      parentConv.pendingSpawns.find((p) => !p.matched && Math.abs(at - p.at) <= 60_000);
    if (!candidate) return;
    candidate.matched = true;
    child.spawnRole ??= candidate.role;
    child.spawnType ??= candidate.typeName;
    child.spawnModel ??= candidate.model;
    child.spawnPrompt ??= candidate.prompt;
    if (!child.firstPromptRaw && candidate.promptRaw) child.firstPromptRaw = candidate.promptRaw;
  }

  private emit(root: RootSession, conv: Conversation, kind: ActivityEvent['kind'], text: string, t: number, key: string, data: Record<string, unknown> | null = null): void {
    // Avoid spamming historical events from old spool entries on startup.
    if (Date.now() - t > INACTIVE_MS) return;
    const agentId = conv.id === root.id ? null : clip(conv.id, LIMITS.id);
    const id = `${root.id}:${agentId ?? 'main'}:${kind}:${String(t)}:${key}`;
    if (root.events.some((e) => e.id === id)) return;
    root.events.push({ id, t, kind, agentId, text: clip(text, LIMITS.text), data });
    if (root.events.length > EVENTS_KEPT) root.events.splice(0, root.events.length - EVENTS_KEPT);
  }

  private pushRow(root: RootSession, row: QueuedRow): void {
    if (capture === 'off') return;
    const stamp = row.t1 ?? row.t0;
    if (Date.now() - stamp > LIVE_WINDOW_MS) return;
    root.rows.push(row);
    if (root.rows.length > EVENTS_KEPT) root.rows.splice(0, root.rows.length - EVENTS_KEPT);
  }

  private isWatched(root: RootSession, conv: Conversation): boolean {
    if (!this.activityFeed) return false;
    const loopKey = conv.id === root.id ? MAIN_LOOP : conv.id;
    return root.watched.includes(loopKey);
  }

  private feedEntry(root: RootSession, conv: Conversation, entry: ActivityEntry): void {
    if (entry.at < PROCESS_STARTED_AT || !this.isWatched(root, conv)) return;
    conv.activity.push(entry);
    if (conv.activity.length > ACTIVITY_KEPT) conv.activity.splice(0, conv.activity.length - ACTIVITY_KEPT);
  }

  private finishFeedEntry(conv: Conversation, id: string, patch: { failed?: boolean; exitCode?: number }): void {
    const e = [...conv.activity].reverse().find((x) => x.kind === 'tool' && x.id === id);
    if (!e) return;
    e.done = true;
    if (patch.failed) e.failed = true;
    // ActivityEntry.exitCode validates as non-negative (countOrNull); negative signal codes stay on TraceRow.exit only.
    if (patch.exitCode !== undefined && patch.exitCode >= 0) e.exitCode = patch.exitCode;
  }

  /** Applies one hook record from the spool. */
  applyHook(rec: HookRecord, lineKey: string): void {
    if (rec.appDir) this.summaries.addDir(rec.appDir);
    if (rec.tp) this.summaries.addFromTranscript(rec.tp);

    const summaryRoot = this.summaries.rootOf(rec.cid);
    const rootId = rec.rootCid && rec.rootCid !== rec.cid ? rec.rootCid : summaryRoot.rootId;
    const parentId = rootId !== rec.cid ? (summaryRoot.parentId ?? rootId) : null;

    // Ensure root conversation exists even if a child hook arrived first.
    if (rootId !== rec.cid && !this.convs.has(rootId)) {
      this.ensureConv(rootId, rootId, null, rec.t);
    }
    const conv = this.ensureConv(rec.cid, rootId, parentId, rec.t);
    const root = this.ensureRoot(rootId);
    const isRoot = conv.id === root.id;

    conv.firstHookAt = conv.firstHookAt === null ? rec.t : Math.min(conv.firstHookAt, rec.t);
    conv.startedAt = Math.min(conv.startedAt, rec.t);
    conv.lastActivityAt = Math.max(conv.lastActivityAt ?? 0, rec.t);

    if (rec.cwd) {
      conv.cwd = rec.cwd;
      const rootConv = this.convs.get(rootId);
      if (rootConv && !rootConv.cwd) rootConv.cwd = rec.cwd;
    }
    if (rec.appDir) conv.appDir = rec.appDir;
    if (rec.tp) {
      conv.preferredTranscript = rec.tp;
      conv.appDir ??= this.summaries.addFromTranscript(rec.tp);
    }
    if (rec.ver) {
      conv.engineVersion = rec.ver;
      const rootConv = this.convs.get(rootId);
      if (rootConv && !rootConv.engineVersion) rootConv.engineVersion = rec.ver;
    }
    const surface = hostSurfaceFromPath(conv.appDir ?? conv.preferredTranscript);
    if (surface) {
      conv.hostSurface = surface;
      const rootConv = this.convs.get(rootId);
      if (rootConv && !rootConv.hostSurface) rootConv.hostSurface = surface;
    }
    if (rec.m) {
      const { model, effort } = splitModelEffort(rec.m);
      if (model && (!conv.model || /\s/.test(conv.model) || !/\s/.test(model))) conv.model = model;
      if (effort) conv.effort = effort;
    }
    if (rec.prompt && !conv.firstPrompt) conv.firstPrompt = rec.prompt.slice(0, EXCERPT_RAW_MAX);

    // A live event after startup or within the active window makes the root session reportable and revives a done one.
    if (rec.t >= PROCESS_STARTED_AT || Date.now() - rec.t < INACTIVE_MS) {
      root.reportable = true;
      if ((root.endReason === 'inactive' || root.endReason === 'exit') && rec.t >= (root.doneAt ?? 0)) {
        root.doneAt = null;
        root.endReason = null;
        root.revivedAt = rec.t;
      }
    }

    if (!conv.announced) {
      conv.announced = true;
      if (isRoot) {
        this.emit(root, conv, 'start', `session.start${conv.model ? ` · ${conv.model}` : ''}`, rec.t, lineKey);
      } else {
        const desc = conv.spawnRole ?? conv.spawnType ?? this.summaries.get(conv.id)?.agentName ?? 'subagent';
        this.emit(root, conv, 'spawn', `spawned ${desc}`, rec.t, lineKey, { kind: 'subagent' });
      }
    }

    switch (rec.ev) {
      case 'SessionStart':
        conv.status = 'running';
        conv.waitReason = null;
        conv.waitNote = null;
        conv.waitingBackground = false;
        conv.backgroundStopAt = null;
        if (!isRoot) {
          conv.agentStatus = 'running';
          conv.endedAt = null;
        }
        break;

      case 'PreInvocation': {
        conv.status = 'running';
        conv.waitReason = null;
        conv.waitNote = null;
        conv.waitingBackground = false;
        conv.backgroundStopAt = null;
        if (!isRoot) {
          conv.agentStatus = 'running';
          conv.endedAt = null;
          conv.failure = null;
        } else if (!conv.openTurn) {
          const id = `turn:${String(rec.t)}:${String(rec.steps ?? 0)}`;
          conv.openTurn = { id, t0: rec.t, promptMatched: false };
          this.pushRow(root, { id, kind: 'turn', agentId: null, t0: rec.t, t1: null, end: null });
        }
        break;
      }

      case 'PostInvocation':
        conv.status = 'running';
        conv.waitReason = null;
        conv.waitNote = null;
        conv.waitingBackground = false;
        conv.backgroundStopAt = null;
        break;

      case 'PreToolUse':
        this.onPreToolUse(root, conv, rec, lineKey);
        break;

      case 'PostToolUse':
        this.onPostToolUse(root, conv, rec);
        break;

      case 'Stop':
        this.onStop(root, conv, rec, lineKey);
        break;
    }
  }

  private onPreToolUse(root: RootSession, conv: Conversation, rec: HookRecord, lineKey: string): void {
    const isRoot = conv.id === root.id;
    const tool = rec.tool ?? 'tool';
    const tuid = rec.tuid ?? `hook:${lineKey}`;

    if (!conv.hookCallsById.has(tuid)) {
      conv.toolCalls++;
      const call: HookToolCall = {
        tuid,
        tool,
        stepIdx: rec.stepIdx ?? null,
        turnSeq: conv.turnSeq,
        t0: rec.t,
        t1: null,
        callHash: rec.callHash ?? null,
        hookErr: null,
        hookErrHash: null,
        outcome: null,
        exit: null,
        reconciled: false,
        awaitingExit: false,
      };
      keepMap(conv.hookCallsById, tuid, call);
      conv.hookCallOrder.push(call);
      if (conv.hookCallOrder.length > CALLS_KEPT) conv.hookCallOrder.shift();
      if (call.stepIdx !== null) {
        const list = conv.hookCallsByStep.get(call.stepIdx) ?? [];
        list.push(call);
        keepMap(conv.hookCallsByStep, call.stepIdx, list);
      }
    }

    conv.openTools.set(tuid, tool);
    conv.lastTool = tool;
    conv.waitingBackground = false;
    conv.backgroundStopAt = null;
    if (!isRoot) {
      conv.agentStatus = 'running';
      conv.endedAt = null;
    }

    if (tool === 'ask_question') {
      conv.status = 'waiting';
      conv.waitReason = 'input';
      conv.waitNote = rec.ask ? clipFreeText(rec.ask, LIMITS.waitNote) : 'Waiting for answer';
      if (isRoot) this.emit(root, conv, 'wait', conv.waitNote ? `waiting on you: ${conv.waitNote}` : 'waiting on you', rec.t, lineKey);
    } else if (![...conv.openTools.values()].includes('ask_question')) {
      conv.status = 'running';
      conv.waitReason = null;
      conv.waitNote = null;
    }

    if (rec.filePath && EDIT_TOOLS.has(tool) && rec.filePath.startsWith('/') && rec.filePath.length <= LIMITS.path) {
      keepMap(conv.hookEditTimes, rec.filePath, rec.t, CALLS_KEPT);
      this.emit(root, conv, 'edit', `editing ${path.basename(rec.filePath)}`, rec.t, lineKey, { path: rec.filePath });
    }

    if (tool === 'update_steps' && rec.plan?.length) {
      this.applyPlan(root, conv, rec.plan, rec.t, lineKey);
    }

    if (tool === 'invoke_subagent' && rec.spawn) {
      conv.pendingSpawns.push({
        at: rec.t,
        role: rec.spawn.role ?? null,
        typeName: rec.spawn.typeName ?? null,
        model: rec.spawn.model ?? null,
        prompt: rec.spawn.prompt ?? null,
        promptRaw: null,
        matched: false,
      });
      if (conv.pendingSpawns.length > 50) conv.pendingSpawns.shift();
    }

    this.feedEntry(root, conv, {
      at: rec.t,
      kind: 'tool',
      id: tuid,
      text: rec.sum ?? tool,
      ...(rec.cmd ? { command: rec.cmd, ...(rec.cmdCut ? { commandCut: true } : {}) } : {}),
    });
  }

  private onPostToolUse(root: RootSession, conv: Conversation, rec: HookRecord): void {
    const tool = rec.tool ?? (rec.tuid ? conv.openTools.get(rec.tuid) : undefined) ?? 'tool';
    const tuid = rec.tuid ?? [...conv.openTools.keys()].at(-1) ?? `post:${String(rec.t)}`;
    conv.openTools.delete(tuid);
    conv.toolCounts.set(tool, (conv.toolCounts.get(tool) ?? 0) + 1);
    conv.lastTool = tool;

    if (![...conv.openTools.values()].includes('ask_question')) {
      conv.status = 'running';
      conv.waitReason = null;
      conv.waitNote = null;
    }

    let call = conv.hookCallsById.get(tuid);
    if (!call) {
      call = {
        tuid,
        tool,
        stepIdx: rec.stepIdx ?? null,
        turnSeq: conv.turnSeq,
        t0: rec.t,
        t1: rec.t,
        callHash: null,
        hookErr: null,
        hookErrHash: null,
        outcome: null,
        exit: null,
        reconciled: false,
        awaitingExit: false,
      };
      keepMap(conv.hookCallsById, tuid, call);
      conv.hookCallOrder.push(call);
      if (conv.hookCallOrder.length > CALLS_KEPT) conv.hookCallOrder.shift();
      if (call.stepIdx !== null) {
        const list = conv.hookCallsByStep.get(call.stepIdx) ?? [];
        list.push(call);
        keepMap(conv.hookCallsByStep, call.stepIdx, list);
      }
    }
    call.t1 ??= rec.t;

    const hasHookErr = Boolean(rec.err);
    if (hasHookErr) {
      call.hookErr = rec.err!;
      call.hookErrHash = rec.errHash ?? errorHashOf(tool, rec.err!);
      call.outcome = 'failed';
      call.awaitingExit = false;
      recomputeToolFailures(conv);
      this.finishFeedEntry(conv, tuid, { failed: true });
      this.emitToolRow(root, conv, call, call.hookErrHash);
      return;
    }

    // If transcript GENERIC already reconciled this call before PostToolUse arrived, keep its authoritative outcome/exit.
    if (call.reconciled) return;

    // Check if transcript GENERIC output already arrived for this step before PostToolUse.
    const cached = call.stepIdx !== null ? conv.unmatchedResultsByStep.get(call.stepIdx) : undefined;
    if (cached) {
      conv.unmatchedResultsByStep.delete(call.stepIdx!);
      this.reconcileHookCallWithTranscript(root, conv, call, cached.res, cached.pendingCall);
      return;
    }

    if (tool === 'run_command') {
      // run_command with non-zero exit has `error: ""` on PostToolUse and logs `Command exited with code N.` in transcript GENERIC.
      // Hold awaitingExit until transcript GENERIC confirms exit status, while emitting a provisional row replaced on reconciliation.
      call.outcome = 'ok';
      call.awaitingExit = true;
      recomputeToolFailures(conv);
      this.finishFeedEntry(conv, tuid, {});
      this.emitToolRow(root, conv, call, null);
    } else {
      call.outcome = 'ok';
      call.awaitingExit = false;
      recomputeToolFailures(conv);
      this.finishFeedEntry(conv, tuid, {});
      this.emitToolRow(root, conv, call, null);
    }
  }

  private onStop(root: RootSession, conv: Conversation, rec: HookRecord, lineKey: string): void {
    const isRoot = conv.id === root.id;
    conv.openTools.clear();
    const fClass = failureClassOf(rec.reason);

    if (fClass !== null) {
      const reasonWord = rec.reason ?? 'ERROR';
      const detail = rec.err ? `${reasonWord}: ${rec.err}` : reasonWord;
      if (isRoot) {
        this.emit(root, conv, 'fail', clipFreeText(`turn ended with an error (${detail})`, LIMITS.text), rec.t, lineKey, {
          category: fClass,
          reason: reasonWord,
        });
      } else {
        conv.failure = {
          class: fClass,
          at: rec.t,
          tool: null,
          call: null,
          exitCode: null,
          outputTail: rec.err ? [clipFreeText(rec.err, LIMITS.line)] : [],
          evidence: [clip(`antigravity stop: ${reasonWord}`, LIMITS.line)],
          retriedAs: null,
        };
        const desc = conv.spawnRole ?? conv.spawnType ?? 'agent';
        this.emit(root, conv, 'fail', `failed: ${desc} (${fClass})`, rec.t, lineKey, { class: fClass, reason: reasonWord });
      }
    }

    if (rec.fullyIdle === false) {
      // Waiting on background tasks / subagents: status `'waiting'`, waitReason `null`, non-empty `background` (protocol idleOnBackground).
      conv.status = 'waiting';
      conv.waitReason = null;
      conv.waitNote = null;
      conv.waitingBackground = true;
      conv.backgroundStopAt = rec.t;
      if (!isRoot) conv.agentStatus = 'running';
      return;
    }

    // Fully idle turn close.
    conv.status = 'waiting';
    conv.waitReason = 'idle';
    conv.waitNote = null;
    conv.waitingBackground = false;
    conv.backgroundStopAt = null;
    conv.turnSeq++;
    recomputeToolFailures(conv);

    if (isRoot) {
      if (conv.openTurn) {
        const end = turnEndOf(rec.reason);
        const turn = conv.openTurn;
        conv.openTurn = null;
        conv.recentClosedTurns.push({ id: turn.id, t0: turn.t0, t1: rec.t, end, backfilled: turn.promptMatched });
        if (conv.recentClosedTurns.length > CLOSED_TURNS_KEPT) conv.recentClosedTurns.shift();
        this.pushRow(root, {
          id: turn.id,
          kind: 'turn',
          agentId: null,
          t0: turn.t0,
          t1: rec.t,
          end,
          ...rawOf(capture, { prompt: turn.promptRaw }),
        });
      }
    } else {
      conv.endedAt = rec.t;
      const desc = conv.spawnRole ?? conv.spawnType ?? this.summaries.get(conv.id)?.agentName ?? 'agent';
      if (fClass !== null) {
        conv.agentStatus = 'failed';
      } else if (rec.reason === 'USER_CANCELED' || rec.reason === 'TERMINAL_CUSTOM_HOOK') {
        conv.agentStatus = 'aborted';
        this.emit(root, conv, 'note', `aborted: ${desc}`, rec.t, lineKey);
      } else {
        conv.agentStatus = 'done';
        this.emit(root, conv, 'done', `finished: ${desc}`, rec.t, lineKey);
      }
    }
  }

  private applyPlan(root: RootSession, conv: Conversation, steps: readonly { title: string; status: string }[], at: number, key: string): void {
    if (at < conv.planAt) return;
    conv.planAt = at;
    const next: PlanStep[] = steps.slice(0, LIMITS.planSteps).map((s, i) => ({
      id: `plan-${String(i + 1)}`,
      text: clip(s.title.replace(/\s+/g, ' ').trim(), LIMITS.text),
      activeText: null,
      state: PLAN_STATE[s.status] ?? 'pending',
      ownerAgentId: null,
      ownerLabel: null,
    }));
    const was = conv.plan ?? [];
    conv.plan = next;
    if (conv.id !== root.id) return;
    if (!was.length && next.length) this.emit(root, conv, 'plan', 'plan started', at, `${key}.s`);
    next.forEach((s, i) => {
      if (s.state === 'active' && was[i]?.state !== 'active') this.emit(root, conv, 'plan', `step started: ${s.text}`, at, `${key}.${String(i)}`);
    });
    if (next.length && next.every((s) => s.state === 'done') && !was.every((s) => s.state === 'done')) {
      this.emit(root, conv, 'plan', `plan complete: ${String(next.length)} steps`, at, `${key}.c`);
    }
  }

  private emitToolRow(
    root: RootSession,
    conv: Conversation,
    call: HookToolCall,
    errorHash: string | null,
    ephemeral?: { input?: string; output?: string },
  ): void {
    if (capture === 'off') return;
    const agentId = conv.id === root.id ? null : clip(conv.id, LIMITS.id);
    // Prefix subagent hook tool row IDs so they can never collide with root or sibling tool rows in trace_rows.
    const id = agentId === null ? clip(call.tuid, LIMITS.id) : clip(`${agentId}:${call.tuid}`, LIMITS.id);
    const raw: RowText | undefined =
      capture === 'full'
        ? rawOf(capture, { input: ephemeral?.input, output: ephemeral?.output ?? call.hookErr ?? undefined }).raw
        : undefined;
    this.pushRow(root, {
      id,
      kind: 'tool',
      agentId,
      t0: call.t0,
      t1: call.t1,
      tool: clip(call.tool, LIMITS.short),
      outcome: call.outcome,
      exit: call.exit,
      callHash: call.callHash,
      errorHash,
      ...(raw ? { raw } : {}),
    });
  }

  private reconcileHookCallWithTranscript(
    root: RootSession,
    conv: Conversation,
    call: HookToolCall,
    res: TranscriptResultCache,
    pendingCall: PendingTranscriptCall | null,
  ): void {
    call.reconciled = true;
    if (pendingCall) call.callHash ??= pendingCall.callHash;
    const ephemeral =
      capture === 'full'
        ? {
            input: pendingCall?.rawArgs ? rawText(pendingCall.rawArgs) : undefined,
            output: res.output ? rawText(res.output) : undefined,
          }
        : undefined;
    if (res.startedAt !== null && call.t0 === call.t1) call.t0 = res.startedAt;
    if (res.completedAt !== null) call.t1 = res.completedAt;

    let errHash = call.hookErrHash;
    if (!call.hookErr) {
      if (call.tool === 'run_command' && res.exitCode !== null && res.exitCode !== 0) {
        call.outcome = 'failed';
        call.exit = res.exitCode;
        errHash = errorHashOf(call.tool, res.errorBody);
        this.finishFeedEntry(conv, call.tuid, { failed: true, exitCode: res.exitCode });
      } else if (res.status === 'ERROR') {
        call.outcome = 'failed';
        call.exit = res.exitCode;
        errHash = errorHashOf(call.tool, res.errorBody || res.output);
        this.finishFeedEntry(conv, call.tuid, { failed: true, ...(res.exitCode !== null ? { exitCode: res.exitCode } : {}) });
      } else {
        call.outcome = 'ok';
        call.exit = res.exitCode;
        this.finishFeedEntry(conv, call.tuid, res.exitCode !== null ? { exitCode: res.exitCode } : {});
      }
    }
    call.awaitingExit = false;
    recomputeToolFailures(conv);
    this.emitToolRow(root, conv, call, errHash, ephemeral);
  }

  /** Tails transcripts for reportable conversations only, up to `budget` bytes total. */
  drainTranscripts(budget: number): void {
    let left = budget;
    const appDirs = this.summaries.appDirs();
    const targets: { root: RootSession; conv: Conversation }[] = [];
    for (const root of this.roots.values()) {
      if (!root.reportable) continue;
      for (const conv of this.familyOf(root)) {
        if (!conv.transcript.path || path.basename(conv.transcript.path) === 'transcript.jsonl') {
          const resolved = resolveTranscriptPath(conv.preferredTranscript, conv.appDir ? [conv.appDir, ...appDirs] : appDirs, conv.id);
          if (resolved && resolved !== conv.transcript.path) {
            conv.transcript.attach(resolved);
            conv.drained = false;
          }
        }
        targets.push({ root, conv });
      }
    }
    for (const { root, conv } of targets) {
      if (!conv.transcript.path) {
        conv.drained = true;
        continue;
      }
      if (left <= 0) {
        conv.drained = false;
        continue;
      }
      const { steps, bytes } = conv.transcript.read(left);
      left = Math.max(0, left - bytes);
      for (const step of steps) this.applyTranscriptStep(root, conv, step);
      conv.drained = conv.transcript.caughtUp();
    }
  }

  private applyTranscriptStep(root: RootSession, conv: Conversation, step: TranscriptStep): void {
    const isRoot = conv.id === root.id;
    const at = step.at ?? Date.now();
    if (step.at !== null) {
      conv.startedAt = Math.min(conv.startedAt, step.at);
      conv.lastActivityAt = Math.max(conv.lastActivityAt ?? 0, step.at);
    }

    switch (step.kind) {
      case 'userInput': {
        // Clear any leftover pending tool calls from a prior interrupted/denied turn so FIFO pairing cannot shift.
        conv.pendingTranscriptCalls.length = 0;
        if (!step.text) break;
        if (!conv.firstPrompt) conv.firstPrompt = step.text.slice(0, EXCERPT_RAW_MAX);
        if (capture === 'full' && !conv.firstPromptRaw) conv.firstPromptRaw = rawText(step.text);
        if (!isRoot) break;
        // Match the closest unmatched hook turn (open or recently closed) within 10 s so fast back-to-back turns never cross-bind.
        const openDist = conv.openTurn && !conv.openTurn.promptMatched ? Math.abs(at - conv.openTurn.t0) : Infinity;
        let closedMatch: ClosedTurn | undefined;
        let closedDist = Infinity;
        for (const t of conv.recentClosedTurns) {
          if (t.backfilled) continue;
          const d = Math.abs(at - t.t0);
          if (d <= 10_000 && d < closedDist) {
            closedDist = d;
            closedMatch = t;
          }
        }
        if (openDist <= 10_000 && openDist <= closedDist && conv.openTurn) {
          conv.openTurn.promptMatched = true;
          if (capture === 'full') {
            conv.openTurn.promptRaw = joinRaw(conv.openTurn.promptRaw, step.text);
            this.pushRow(root, {
              id: conv.openTurn.id,
              kind: 'turn',
              agentId: null,
              t0: conv.openTurn.t0,
              t1: null,
              end: null,
              ...rawOf(capture, { prompt: conv.openTurn.promptRaw }),
            });
          }
          break;
        }
        if (closedMatch) {
          closedMatch.backfilled = true;
          if (capture === 'full') {
            this.pushRow(root, {
              id: closedMatch.id,
              kind: 'turn',
              agentId: null,
              t0: closedMatch.t0,
              t1: closedMatch.t1,
              end: closedMatch.end,
              ...rawOf(capture, { prompt: rawText(step.text) }),
            });
          }
          break;
        }
        // Only synthesize a fallback turn row for pre-hook / non-hooked history; never assign conv.openTurn (live hooks own it).
        if ((conv.firstHookAt === null || at < conv.firstHookAt - 2000) && Date.now() - at <= LIVE_WINDOW_MS) {
          const id = `turn:step:${String(step.stepIndex)}`;
          const promptRaw = capture === 'full' ? rawText(step.text) : undefined;
          this.pushRow(root, { id, kind: 'turn', agentId: null, t0: at, t1: null, end: null, ...rawOf(capture, { prompt: promptRaw }) });
        }
        break;
      }

      case 'planner': {
        conv.plannerSteps++;
        if (step.model && (!conv.model || /\s/.test(conv.model) || !/\s/.test(step.model))) conv.model = step.model;
        if (step.effort) conv.effort = step.effort;
        const usageModel = step.model ?? conv.model ?? 'unknown';
        if (step.tokens) addTokens(conv.usage, usageModel, step.tier, step.tokens);
        if (step.contextTokens !== null) conv.contextTokens = step.contextTokens;
        if (step.content) {
          conv.lastAnswer = step.content.slice(0, EXCERPT_RAW_MAX);
          if (capture === 'full') {
            const nextRaw = rawText(step.content);
            if (nextRaw !== conv.lastAnswerRaw) {
              conv.lastAnswerRaw = nextRaw;
              conv.answerSent = false;
            }
          }
          this.feedEntry(root, conv, { at, kind: 'text', text: activityText(step.content) });
        }
        const agentId = isRoot ? null : clip(conv.id, LIMITS.id);
        this.pushRow(root, {
          id: `${agentId === null ? '' : `${agentId}:`}req:${String(step.stepIndex)}`,
          kind: 'request',
          agentId,
          t0: at,
          t1: null,
          model: step.model ? clip(step.model, LIMITS.short) : conv.model ? clip(conv.model, LIMITS.short) : null,
          effort: step.effort ? clip(step.effort, LIMITS.short) : conv.effort ? clip(conv.effort, LIMITS.short) : null,
          tokens: step.tokens,
          stop: step.status ? clip(step.status, LIMITS.short) : null,
          ...rawOf(capture, { message: step.content || undefined, thinking: step.thinking || undefined }),
        });

        // Queue tool calls for pairing with subsequent GENERIC tool output lines.
        for (const tc of step.toolCalls) {
          conv.pendingTranscriptCalls.push({ ...tc, plannerStep: step.stepIndex, at });
          if (conv.pendingTranscriptCalls.length > CALLS_KEPT) conv.pendingTranscriptCalls.shift();
          this.applyTranscriptToolCallMetadata(root, conv, tc, at, step.stepIndex);
        }
        break;
      }

      case 'toolResult': {
        const pendingCall = conv.pendingTranscriptCalls.shift() ?? null;
        const res: TranscriptResultCache = {
          at,
          status: step.status,
          startedAt: step.startedAt,
          completedAt: step.completedAt,
          output: step.output,
          exitCode: step.exitCode,
          errorBody: step.errorBody,
        };

        // If this was `invoke_subagent`, see if the output names the spawned child UUID so parallel spawns bind accurately.
        if (pendingCall?.name === 'invoke_subagent') {
          const uuid = UUID_RE.exec(step.output)?.[0];
          if (uuid) this.bindSpawnById(conv, uuid, pendingCall.args);
        }

        const matched = this.findHookCallForResult(conv, step.stepIndex, pendingCall?.name ?? null, res.startedAt ?? at);
        if (matched) {
          this.reconcileHookCallWithTranscript(root, conv, matched, res, pendingCall);
        } else if (conv.firstHookAt !== null && at >= conv.firstHookAt - 2000) {
          // Live hooked session where transcript outpaced the hook: cache for imminent PostToolUse so one tuid row is emitted.
          keepMap(conv.unmatchedResultsByStep, step.stepIndex, { res, pendingCall }, 100);
        } else if (pendingCall) {
          // Historical or non-hooked tool call: record counts and row without duplicating hook-observed calls.
          conv.toolCalls++;
          conv.toolCounts.set(pendingCall.name, (conv.toolCounts.get(pendingCall.name) ?? 0) + 1);
          conv.lastTool = pendingCall.name;
          const failed = (pendingCall.name === 'run_command' && res.exitCode !== null && res.exitCode !== 0) || res.status === 'ERROR';
          const outcome = failed ? 'failed' : 'ok';
          const errHash = failed ? errorHashOf(pendingCall.name, res.errorBody || res.output) : null;
          const agentId = isRoot ? null : clip(conv.id, LIMITS.id);
          this.pushRow(root, {
            id: `${agentId === null ? '' : `${agentId}:`}step:${String(step.stepIndex)}`,
            kind: 'tool',
            agentId,
            t0: res.startedAt ?? pendingCall.at,
            t1: res.completedAt ?? at,
            tool: clip(pendingCall.name, LIMITS.short),
            outcome,
            exit: res.exitCode,
            callHash: pendingCall.callHash ?? callHash(pendingCall.name, pendingCall.rawArgs),
            errorHash: errHash,
            ...rawOf(capture, { input: pendingCall.rawArgs || undefined, output: res.output || undefined }),
          });
        }
        break;
      }

      case 'system':
        break;
    }
  }

  private applyTranscriptToolCallMetadata(root: RootSession, conv: Conversation, tc: TranscriptToolCall, at: number, stepIndex: number): void {
    if (tc.name === 'update_steps' && Array.isArray(tc.args.steps)) {
      const plan = (tc.args.steps as unknown[]).flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const s = item as Record<string, unknown>;
        return typeof s.title === 'string' && s.title.trim() ? [{ title: s.title.trim(), status: typeof s.status === 'string' ? s.status : 'pending' }] : [];
      });
      if (plan.length) this.applyPlan(root, conv, plan, at, `tr${String(stepIndex)}`);
    } else if (EDIT_TOOLS.has(tc.name)) {
      const rawPath = [tc.args.Path, tc.args.TargetFile, tc.args.file_path, tc.args.path].find((v): v is string => typeof v === 'string' && v.trim() !== '');
      if (rawPath) {
        const abs = path.isAbsolute(rawPath) ? path.normalize(rawPath) : conv.cwd ? path.resolve(conv.cwd, rawPath) : null;
        if (abs && abs.startsWith('/') && abs.length <= LIMITS.path) {
          const prevHook = conv.hookEditTimes.get(abs) ?? 0;
          if (Math.abs(at - prevHook) > 10_000 && at >= PROCESS_STARTED_AT) {
            this.emit(root, conv, 'edit', `editing ${path.basename(abs)}`, at, `tr${String(stepIndex)}`, { path: abs });
          }
        }
      }
    } else if (tc.name === 'invoke_subagent' && capture === 'full' && typeof tc.args.Prompt === 'string') {
      const role = typeof tc.args.Role === 'string' ? tc.args.Role : null;
      const match = conv.pendingSpawns.find((p) => !p.promptRaw && (!role || p.role === role));
      if (match) match.promptRaw = rawText(tc.args.Prompt);
    }
  }

  private bindSpawnById(parent: Conversation, childId: string, args: Record<string, unknown>): void {
    const child = this.convs.get(childId);
    if (!child || child.id === parent.id) return;
    if (typeof args.Role === 'string' && args.Role.trim()) child.spawnRole = args.Role.trim();
    if (typeof args.TypeName === 'string' && args.TypeName.trim()) child.spawnType = args.TypeName.trim();
    if (typeof args.Model === 'string' && args.Model.trim()) child.spawnModel = args.Model.trim();
    if (typeof args.Prompt === 'string' && args.Prompt.trim()) {
      child.spawnPrompt = args.Prompt.trim();
      if (capture === 'full') child.firstPromptRaw = rawText(args.Prompt);
    }
  }

  private findHookCallForResult(conv: Conversation, stepIndex: number, expectedTool: string | null, at: number): HookToolCall | null {
    const byStep = conv.hookCallsByStep.get(stepIndex);
    if (byStep) {
      const hit = byStep.find((c) => !c.reconciled && (!expectedTool || c.tool === expectedTool)) ?? byStep.find((c) => !c.reconciled);
      if (hit) return hit;
    }
    if (!expectedTool) return null;
    return (
      conv.hookCallOrder.find((c) => !c.reconciled && c.tool === expectedTool && c.t1 !== null) ??
      conv.hookCallOrder.find((c) => !c.reconciled && c.tool === expectedTool && Math.abs(at - c.t0) <= 300_000) ??
      null
    );
  }

  /** Syncs summary DB metadata (`killed`, `parent_conversation_id`, `workspacePath`, `lastModifiedAt`) and evaluates inactivity. */
  syncMetadata(now: number): string[] {
    const forgotten: string[] = [];
    this.summaries.refresh(now);
    for (const conv of [...this.convs.values()]) {
      const summary = this.summaries.get(conv.id);
      if (!summary) continue;
      if (!conv.cwd && summary.workspacePath) conv.cwd = summary.workspacePath;
      if (!conv.appDir && summary.appDir) conv.appDir = summary.appDir;
      if (!conv.hostSurface) conv.hostSurface = hostSurfaceFromPath(summary.appDir);
      // Re-resolve parent/root if DB reveals one not seen on hooks, including nested subagents (depth >= 2).
      if (summary.parentId && summary.parentId !== conv.id) {
        if (conv.rootId === conv.id) {
          const { rootId, parentId } = this.summaries.rootOf(conv.id);
          if (rootId !== conv.id) {
            if (!this.convs.has(rootId)) this.ensureConv(rootId, rootId, null, conv.startedAt);
            this.ensureConv(conv.id, rootId, parentId, conv.startedAt);
          }
        } else if (summary.parentId !== conv.rootId && conv.parentId !== summary.parentId) {
          conv.parentId = summary.parentId;
        }
      }
      if (summary.killed && conv.id !== conv.rootId && conv.agentStatus === 'running') {
        conv.agentStatus = 'aborted';
        conv.endedAt = now;
        conv.openTools.clear();
      }
    }

    for (const root of [...this.roots.values()]) {
      const rootConv = this.convs.get(root.id);
      if (!rootConv) continue;
      const summary = this.summaries.get(root.id);
      const lastAct = this.lastActivityOf(root);
      const summaryKilled = Boolean(summary?.killed) && (root.revivedAt === null || (summary?.lastModifiedAt ?? 0) > root.revivedAt);
      if (summaryKilled) {
        if (root.doneAt === null) {
          root.doneAt = now;
          root.endReason = 'exit';
          rootConv.openTools.clear();
        }
      } else if (root.doneAt === null) {
        const children = this.familyOf(root).slice(1);
        // Antigravity can emit Stop(fullyIdle: false) milliseconds before a finishing subagent flushes; reconcile once
        // conversation_summaries.db confirms not_fully_idle = 0 and no known child is still running.
        if (
          rootConv.status === 'waiting' &&
          rootConv.waitingBackground &&
          rootConv.backgroundStopAt !== null &&
          now - rootConv.backgroundStopAt >= 3_500 &&
          summary &&
          !summary.notFullyIdle &&
          !children.some((c) => c.agentStatus === 'running')
        ) {
          rootConv.waitingBackground = false;
          rootConv.waitReason = 'idle';
          rootConv.backgroundStopAt = null;
          rootConv.turnSeq++;
          recomputeToolFailures(rootConv);
          if (rootConv.openTurn) {
            const turn = rootConv.openTurn;
            const t1 = rootConv.lastActivityAt ?? now;
            rootConv.openTurn = null;
            rootConv.recentClosedTurns.push({ id: turn.id, t0: turn.t0, t1, end: 'answer', backfilled: turn.promptMatched });
            if (rootConv.recentClosedTurns.length > CLOSED_TURNS_KEPT) rootConv.recentClosedTurns.shift();
            this.pushRow(root, {
              id: turn.id,
              kind: 'turn',
              agentId: null,
              t0: turn.t0,
              t1,
              end: 'answer',
              ...rawOf(capture, { prompt: turn.promptRaw }),
            });
          }
        }
        const trulyIdle =
          rootConv.status === 'waiting' &&
          rootConv.waitReason === 'idle' &&
          !rootConv.waitingBackground &&
          rootConv.openTools.size === 0 &&
          !children.some((c) => c.agentStatus === 'running');
        // Idle turns expire after INACTIVE_MS (5 min); active turns/asks/tools/subagents use LIVE_WINDOW_MS (30 min) so Stuck/Needs-you stay visible.
        const limitMs = trulyIdle ? INACTIVE_MS : LIVE_WINDOW_MS;
        if (lastAct !== null && now - lastAct >= limitMs) {
          root.doneAt = now;
          root.endReason = 'inactive';
          rootConv.openTools.clear();
        } else if (!root.reportable && !trulyIdle && lastAct !== null && now - lastAct < LIVE_WINDOW_MS) {
          // A session still active (running, ask_question, open tool, subagents) across a reporter restart is live and reportable.
          root.reportable = true;
        }
      }
      // Evict stale non-reportable roots (inactive or killed) from memory once past LIVE_WINDOW_MS.
      const staleSince = lastAct ?? root.doneAt;
      if (!root.reportable && root.doneAt !== null && staleSince !== null && now - staleSince >= LIVE_WINDOW_MS) {
        this.forget(root.id);
        forgotten.push(root.id);
      }
    }
    return forgotten;
  }

  lastActivityOf(root: RootSession): number | null {
    const members = this.familyOf(root);
    let latest = 0;
    for (const c of members) {
      if (c.lastActivityAt !== null && c.lastActivityAt > latest) latest = c.lastActivityAt;
      const lmt = this.summaries.get(c.id)?.lastModifiedAt ?? null;
      if (lmt !== null && lmt > latest) latest = lmt;
    }
    return latest || null;
  }

  familyOf(root: RootSession): Conversation[] {
    const rootConv = this.convs.get(root.id);
    if (!rootConv) return [];
    const out: Conversation[] = [rootConv];
    for (const childId of root.children) {
      const ch = this.convs.get(childId);
      if (ch) out.push(ch);
    }
    return out;
  }

  usageReady(root: RootSession): boolean {
    return this.familyOf(root).every((c) => c.drained && c.transcript.caughtUp());
  }

  setWatched(root: RootSession, watched: readonly string[]): void {
    root.watched = [...watched];
    for (const c of this.familyOf(root)) {
      if (!this.isWatched(root, c)) c.activity = [];
    }
  }

  drainEvents(root: RootSession): ActivityEvent[] {
    return root.events.splice(0);
  }

  drainRows(root: RootSession): QueuedRow[] {
    return root.rows.splice(0);
  }

  /** Marks any agent full texts included in an accepted report as sent and frees their raw buffers. */
  markFullTextsSent(report: Report): void {
    for (const a of report.agents) {
      const c = this.convs.get(a.id);
      if (!c) continue;
      if (a.promptText !== undefined) {
        c.promptSent = true;
        c.firstPromptRaw = null;
      }
      if (a.answerText !== undefined) {
        c.answerSent = true;
        c.lastAnswerRaw = null;
      }
    }
  }

  private backgroundFor(root: RootSession, children: readonly Conversation[]): BackgroundWait {
    const running = children.filter((c) => c.agentStatus === 'running');
    const tasks: BackgroundTask[] = running.length
      ? running.slice(0, LIMITS.backgroundTasks).map((c) => ({
          type: 'agent',
          description: clip(c.spawnRole ?? c.spawnType ?? this.summaries.get(c.id)?.agentName ?? 'subagent', LIMITS.backgroundDescription),
          status: 'running',
        }))
      : [{ type: 'other', description: 'background work', status: 'running' }];
    return { tasks, wakeAt: null };
  }

  private agentReport(root: RootSession, c: Conversation, ready: boolean, fullBudget: { spent: number }): AgentReport {
    const summary: SummaryRow | null = this.summaries.get(c.id);
    const type = clip(summary?.agentName ?? c.spawnType ?? c.spawnRole ?? 'subagent', LIMITS.short);
    const name = c.spawnRole ? clip(c.spawnRole, LIMITS.name) : summary?.agentName ? clip(summary.agentName, LIMITS.name) : null;
    const desc = clip(shortName(summary?.title, LIMITS.text) || shortName(c.spawnRole, LIMITS.text) || excerpt(c.firstPrompt ?? c.spawnPrompt), LIMITS.text);
    const model = c.model ? clip(c.model, LIMITS.short) : c.spawnModel && c.spawnModel !== 'inherit' ? clip(c.spawnModel, LIMITS.short) : null;
    const effort = c.effort ? clip(c.effort, LIMITS.short) : null;
    const context: ContextFill = c.contextTokens !== null ? { tokens: c.contextTokens, window: null, percent: null } : NO_CONTEXT;
    const watched = this.isWatched(root, c);

    const agent: AgentReport = {
      id: clip(c.id, LIMITS.id),
      parentId: c.parentId && c.parentId !== root.id ? clip(c.parentId, LIMITS.id) : null,
      kind: 'subagent',
      type,
      name,
      description: desc,
      model,
      effort,
      effortSource: effort ? 'observed' : 'unknown',
      status: c.agentStatus,
      startedAt: c.startedAt,
      endedAt: c.agentStatus === 'running' || c.agentStatus === 'queued' ? null : c.endedAt,
      context,
      costUsdEst: null,
      ...(ready && c.transcript.path !== null ? { usageByModel: mergeUsage([c]) } : {}),
      skills: [],
      lastTool: c.lastTool ? clip(c.lastTool, LIMITS.short) : null,
      toolCalls: c.toolCalls,
      toolCounts: countsByTool(c.toolCounts),
      steps: { done: c.plannerSteps, total: null },
      blowouts: null,
      toolFailures: c.toolFailures,
      failure: c.agentStatus === 'failed' ? c.failure : null,
      promptExcerpt: excerpt(c.firstPrompt ?? c.spawnPrompt),
      answerExcerpt: c.lastAnswer ? excerpt(c.lastAnswer) : null,
      ...(watched && c.activity.length ? { activity: [...c.activity] } : {}),
      lastActivityAt: c.lastActivityAt,
      toolOpen: c.openTools.size > 0,
    };

    if (capture === 'full') {
      const fits = (raw: string | null, alreadySent: boolean): string | undefined => {
        if (!raw || alreadySent) return undefined;
        const text = keptText(raw);
        if (fullBudget.spent > 0 && fullBudget.spent + text.length > FULL_TEXT_BUDGET) return undefined;
        fullBudget.spent += text.length;
        return text;
      };
      const pt = fits(c.firstPromptRaw, c.promptSent);
      if (pt) agent.promptText = pt;
      const at = c.agentStatus !== 'running' ? fits(c.lastAnswerRaw, c.answerSent) : undefined;
      if (at) agent.answerText = at;
    }

    return agent;
  }

  /** Builds a complete protocol v1 Report snapshot for one root Antigravity session. */
  buildReport(root: RootSession, machine: MachineInfo, version: string, now: number): Report | null {
    const rootConv = this.convs.get(root.id);
    if (!rootConv) return null;
    const family = this.familyOf(root);
    const children = family
      .slice(1)
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-LIMITS.agents);
    const ready = this.usageReady(root);
    const summary = this.summaries.get(root.id);
    const rawTitle = summary?.title ?? this.summaries.fallbackTitle(root.id, rootConv.appDir);
    const namedTitle = shortName(rawTitle, 80) || promptName(rootConv.firstPrompt, 80) || null;
    const done = root.doneAt !== null;
    const status = done ? 'done' : rootConv.status;
    const waitReason = done || status !== 'waiting' ? null : rootConv.waitReason;
    const waitNote = !done && status === 'waiting' && waitReason === 'input' && rootConv.waitNote ? clip(rootConv.waitNote, LIMITS.waitNote) : null;
    const background = !done && status === 'waiting' && waitReason === null && rootConv.waitingBackground ? this.backgroundFor(root, children) : null;
    const watched = this.isWatched(root, rootConv);
    const fullBudget = { spent: 0 };

    const report: Report = {
      v: 1,
      sentAt: now,
      provider: PROVIDER,
      reporter: {
        name: NAME,
        version,
        engineVersion: rootConv.engineVersion ? clip(rootConv.engineVersion, LIMITS.short) : null,
        hostSurface: rootConv.hostSurface,
      },
      machine,
      session: {
        id: rootConv.id,
        name: displayName(rootConv.id, namedTitle, { git: root.git, projectRoot: root.projectRoot }),
        status,
        waitReason,
        waitNote,
        endReason: done ? (root.endReason ?? 'inactive') : null,
        resumeId: rootConv.id,
        startedAt: rootConv.startedAt,
        cwd: rootConv.cwd,
        projectRoot: root.projectRoot,
        repoName: root.repoName,
        git: root.git,
        model: rootConv.model ? clip(rootConv.model, LIMITS.short) : null,
        effort: rootConv.effort ? clip(rootConv.effort, LIMITS.short) : null,
        context: rootConv.contextTokens !== null ? { tokens: rootConv.contextTokens, window: null, percent: null } : NO_CONTEXT,
        costUsd: null,
        ...(ready && family.some((c) => c.transcript.path !== null) ? { usageByModel: mergeUsage(family) } : {}),
        rateLimits: [],
        blowouts: null,
        toolFailures: rootConv.toolFailures,
        plan: rootConv.plan ? { title: null, source: 'TodoWrite', steps: rootConv.plan } : null,
        loop: {
          skills: [],
          lastTool: rootConv.lastTool ? clip(rootConv.lastTool, LIMITS.short) : null,
          toolCalls: rootConv.toolCalls,
          toolCounts: countsByTool(rootConv.toolCounts),
          steps: { done: rootConv.plannerSteps, total: null },
        },
        files: root.files,
        attached: null,
        ...(background ? { background } : {}),
        activityFeed: this.activityFeed,
        ...(watched && rootConv.activity.length ? { activity: [...rootConv.activity] } : {}),
        respond: OBSERVE_ONLY,
        lastActivityAt: rootConv.lastActivityAt,
        toolOpen: !done && rootConv.openTools.size > 0,
      },
      agents: children.map((c) => this.agentReport(root, c, ready, fullBudget)),
      events: [],
    };
    capActivityBudgets(report);
    return report;
  }
}
