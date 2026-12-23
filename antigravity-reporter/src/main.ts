// antigravity-reporter: reports the Antigravity sessions of one machine to the SITREP server, observe-only. It reads Antigravity's
// own store read-only once a second (store.ts), as hermes-reporter reads Hermes's, and posts each session's report with
// codex-reporter's transport, machine identity, redaction and git poll, imported, not copied. Nothing of it runs inside
// Antigravity: no hook, no plugin. Configuration is codex-reporter's
// (codex-reporter/src/config.ts: CODEX_REPORTER_SERVER_URL, CODEX_REPORTER_TOKEN, CODEX_REPORTER_CAPTURE), so one env file
// serves every reporter on the machine.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorKey } from '../../server/src/fleet/errorKey.js';
import {
  callHash,
  checksOf,
  exitPassed,
  LIMITS,
  longLine,
  MAIN_LOOP,
  reporterOf,
  type ActivityEntry,
  type ActivityEvent,
  type AgentReport,
  type AgentStatus,
  type BackgroundTask,
  type ContextFill,
  type MachineInfo,
  type ModelUsage,
  type PlanStep,
  type Report,
  type ToolOutcome,
  type TurnEnd,
} from '../../server/src/fleet/protocol.js';
import { capture, env, serverUrl, token } from '../../codex-reporter/src/config.js';
import { pollRepo, type GitHeld } from '../../codex-reporter/src/git.js';
import { readMachine } from '../../codex-reporter/src/machine.js';
import { LIVE_WINDOW_MS } from '../../codex-reporter/src/mapping.js';
import { activityText, clip, clipFreeText, displayName, excerpt, joinRaw, promptName, rawOf, rawText, shortName, summarizeCall, type QueuedRow } from '../../codex-reporter/src/report.js';
import { loadSaved } from '../../codex-reporter/src/saved.js';
import { JsonlTail } from '../../codex-reporter/src/spool.js';
import { Transport } from '../../codex-reporter/src/transport.js';
import {
  ACTIVE,
  APP,
  CANCELLED,
  Db,
  dbStamp,
  DONE,
  entry,
  ERROR,
  ERROR_MESSAGE,
  KNOWN_REASONS,
  KNOWN_STATUSES,
  KNOWN_TYPES,
  PROMPT,
  readHeld,
  readSummaries,
  RUNNING,
  safe,
  TOOL,
  transcriptFile,
  TRUNCATED,
  WAITING,
  type Execution,
  type Holder,
  type Step,
  type Summary,
  type ToolDetail,
} from './store.js';
// This package's manifest: the build copies it beside dist/antigravity-reporter/src/, so the same import finds it there.
import manifest from '../package.json' with { type: 'json' };

export const VERSION = manifest.version;
const NAME = 'antigravity-reporter';
const PROVIDER = 'antigravity';
/** codex-reporter's cadence: a pass every second, a heartbeat every 5 s; the held conversations every 2 s; git every 10 s. */
const TICK_MS = 1000;
const HEARTBEAT_MS = 5000;
const HELD_MS = 2000;
const GIT_MS = 10_000;
/** Transcript bytes one pass reads, over all conversations. */
const READ_BUDGET = 16 * 1024 * 1024;
/** The main loop's turns kept to be ended: the newest, as many as a live window holds in practice. */
const TURNS_KEPT = 50;
/**
 * Antigravity's termination reasons, as each execution row gives one, and how a turn one of them ended reads: the model
 * answered (4), or the turn's own last step ended it, as a compaction asked for does (9); the person cancelled or refused (2);
 * an error (1).
 */
const FAILED = 1;
const USER_CANCELLED = 2;
const COMPACTION_ENDED = 9;
const ENDS: Readonly<Record<number, TurnEnd>> = { 4: 'answer', [COMPACTION_ENDED]: 'answer', [USER_CANCELLED]: 'aborted', [FAILED]: 'error' };
/** The model tokens are counted under when Antigravity records none (e.g. a compaction without prompt-cache hits): the server marks the cost partial. */
const UNKNOWN_MODEL = 'unknown';
const NO_CONTEXT: ContextFill = { tokens: null, window: null, percent: null };
/** The live activity feed, on unless turned off, as for every reporter (codex-reporter main.ts). */
const activityFeed = !['off', 'false', '0'].includes(env('CODEX_REPORTER_ACTIVITY_FEED').toLowerCase());

const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);
/**
 * What this reporter keeps across a restart (each session's git base), in a file marked as its own. One there it did not write,
 * an earlier Antigravity reporter's at the same path, is replaced at start by an empty one of its own, said once in the log:
 * nothing in it is taken.
 */
const STATE = path.join(os.homedir(), '.sitrep', 'antigravity-reporter-state.json');
const STATE_WRITER = 'antigravity-reporter: store reader';
const saved = loadSaved(STATE, log, NAME);
{
  let prior: unknown;
  try {
    prior = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch (err) {
    prior = (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
  Object.assign(saved, { writer: STATE_WRITER });
  if (prior !== undefined && (prior as { writer?: unknown } | null)?.writer !== STATE_WRITER) {
    saved.acted = [];
    saved.gitBases = {};
    saved.save();
    const mine = safe(() => (JSON.parse(fs.readFileSync(STATE, 'utf8')) as { writer?: unknown }).writer === STATE_WRITER);
    log(`${NAME}: ${mine ? 'replaced' : 'could not replace'} ${STATE}, which this reporter did not write: nothing in it is used`);
  }
}

/** Each model's context window: LiteLLM's `max_input_tokens` in the table the server ships, found from this file up. */
const windows = ((): Map<string, number> => {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++, dir = path.dirname(dir)) {
    const file = path.join(dir, 'server', 'model_prices_and_context_window.json');
    if (!fs.existsSync(file)) continue;
    const table = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { max_input_tokens?: unknown }>;
    return new Map(Object.entries(table).flatMap(([k, v]) => (typeof v.max_input_tokens === 'number' ? [[k, v.max_input_tokens]] : [])));
  }
  log(`${NAME}: problem: no model table found: context windows unknown`);
  return new Map();
})();
const windowOf = (model: string | null): number | null => (model ? (windows.get(`gemini/${model}`) ?? windows.get(model) ?? null) : null);

/** A model id as Antigravity writes it, its effort a suffix (`gemini-4-hydrogen-low`): the model and the effort. */
function modelOf(raw: string | null): { model: string | null; effort: string | null } {
  const m = raw ? /^(.+)-(minimal|low|medium|high|xhigh|max)$/.exec(raw) : null;
  return m ? { model: m[1]!, effort: m[2]! } : { model: raw, effort: null };
}

/**
 * What the reporter cannot read or does not know, each logged once (as hermes-reporter logs a failed read), under a mark the
 * doctor finds: it shows the last one logged since the reporter started that no later `recovered from:` line names. One that
 * can pass is named again so once it has (recovered), and logged again if it comes back.
 */
const told = new Map<string, string>();
function problem(key: string, text: string): void {
  if (told.has(key)) return;
  told.set(key, text);
  log(`${NAME}: problem: ${text}`);
}
function recovered(key: string): void {
  const text = told.get(key);
  if (text !== undefined && told.delete(key)) log(`${NAME}: recovered from: ${text}`);
}
/** A problem that can pass: each different text logged once while it lasts, and each named again once it has passed. */
class Passing {
  private texts: string[] = [];
  now(text: string): void {
    if (this.texts.includes(text)) return;
    this.texts.push(text);
    log(`${NAME}: problem: ${text}`);
  }
  passed(): void {
    for (const t of this.texts) log(`${NAME}: recovered from: ${t}`);
    this.texts = [];
  }
}
const storeProblem = new Passing();
const scanProblem = new Passing();
/** A read of a conversation's database; null, and the problem logged, when it fails, and its passing once one succeeds. */
function dbRead<T>(l: { id: string }, read: () => T): T | null {
  try {
    const out = read();
    recovered(`db:${l.id}`);
    return out;
  } catch (err) {
    problem(`db:${l.id}`, `conversation ${l.id}'s database cannot be read: ${(err as Error).message}`);
    return null;
  }
}

// ---- one conversation: the main loop or a subagent -----------------------------------------------------------------------------

interface Loop {
  id: string;
  summary: Summary | null;
  tail: JsonlTail;
  caughtUp: boolean;
  /** The database as last read: its stamp, its steps, its ended executions, and each step's type, status and birth as last handled. */
  stamp: string;
  steps: Step[];
  execs: Execution[];
  handled: Map<number, string>;
  /**
   * The transcript lines taken, by step, kind and time (a rewound step's line has another time), so a transcript read again
   * from its start, rewritten or cut, counts nothing twice. agy's own `conversations compact` leaves it as it is.
   */
  taken: Set<string>;
  /** Tool steps by index: their details, their status, whether a subagent's is history (null: the main loop's go with their turn), and whether their row is done with. */
  tools: Map<number, { detail: ToolDetail; status: number; history: boolean | null; sent: boolean }>;
  /** Compactions (their step and time) not yet told apart: a manual one ends its execution, an automatic one does not. */
  checkpoints: { step: number; at: number }[];
  started: number | null;
  endedAt: number | null;
  lastActivity: number | null;
  model: string | null;
  effort: string | null;
  context: number | null;
  usage: Map<string, ModelUsage>;
  requests: number;
  calls: number;
  counts: Map<string, number>;
  lastTool: string | null;
  failures: number;
  blowouts: number;
  plan: PlanStep[] | null;
  /** Cached clipped and redacted prompt name (main loop), prompt excerpt (subagent), and newest answer excerpt (subagent). */
  promptName: string | null;
  promptExcerpt: string | null;
  answerExcerpt: string | null;
  /** The live feed's entries while someone watches this loop. */
  activity: ActivityEntry[];
  /**
   * The main loop's turns sent (each one's key, its row as last queued, the execution that ended it, its bounded prompt at full
   * capture); what each turn seen is, decided once (settle); whether each prompt after a turn no execution ended opens a turn of
   * its own, decided once (turnsOf); and its prompts and requests read, held until their turn is sent or dropped.
   */
  turns: { key: string; row: QueuedRow; exec: number | null; prompt: string | undefined }[];
  fates: Map<string, 'history' | 'due' | 'sent'>;
  opens: Map<string, boolean>;
  lines: ({ id: string; step: number; created: number | null } & ({ kind: 'prompt'; content: string } | { kind: 'request'; row: QueuedRow }))[];
  /** What settle() last settled (none since the database was read), so an unchanged loop costs nothing, and the newest execution signature it took. */
  settled: string;
  newestKey: string;
  /** The holder start time last observed for this loop, so a process start or exit marks its session dirty. */
  lastHeldSince: number | null | undefined;
}

const newLoop = (id: string, summary: Summary | null): Loop => ({
  id,
  summary,
  tail: new JsonlTail(transcriptFile(id)),
  caughtUp: false,
  stamp: '',
  steps: [],
  execs: [],
  handled: new Map(),
  taken: new Set(),
  tools: new Map(),
  checkpoints: [],
  started: null,
  endedAt: null,
  lastActivity: null,
  model: null,
  effort: null,
  context: null,
  usage: new Map(),
  requests: 0,
  calls: 0,
  counts: new Map(),
  lastTool: null,
  failures: 0,
  blowouts: 0,
  plan: null,
  promptName: null,
  promptExcerpt: null,
  answerExcerpt: null,
  activity: [],
  turns: [],
  fates: new Map(),
  opens: new Map(),
  lines: [],
  settled: '',
  newestKey: '',
  lastHeldSince: undefined,
});

const lastEnd = (l: Loop): number => l.execs.reduce((m, e) => Math.max(m, e.last), -1);
/**
 * Whether a step can be under way, asking or running in the background now: only if the process that holds its conversation now
 * made it, that is, it was created after that process started (`since`, the holder's start). A process killed mid-run leaves its
 * steps as they were and no end, and a later `agy` that opens the conversation does not end them. `since` null (no start
 * known): every step can; Infinity (a subagent no `agy` holds): none can.
 */
const ours = (x: Step, since: number | null): boolean => since === null || (x.t === null ? since !== Infinity : x.t >= since);
/** An execution under way: a step after the last ended one's last step, other than an error message; or one still pending or generating. */
const underway = (l: Loop, since: number | null): boolean => {
  const end = lastEnd(l);
  return l.steps.some((s) => ours(s, since) && ((s.idx > end && s.type !== ERROR_MESSAGE) || s.status === 1 || s.status === 8));
};
/** Commands still running after their execution ended: background work. */
const background = (l: Loop, since: number | null): Step[] => l.steps.filter((s) => s.type === TOOL && s.status === RUNNING && s.idx <= lastEnd(l) && ours(s, since));
/** Whether a background step is an endless daemon (`run_command` or `schedule` with `IsDaemon: true`), not expected to finish on its own. */
function isDaemonStep(l: Loop, step: Step): boolean {
  const d = l.tools.get(step.idx)?.detail;
  if (!d || (d.tool !== 'run_command' && d.tool !== 'schedule')) return false;
  return safe(() => (JSON.parse(d.input) as Record<string, unknown>).IsDaemon) === true;
}
/** Background work expected to finish (excludes `IsDaemon: true` steps, so an endless daemon never keeps a finished subagent running or masks a stuck state). */
const hasFiniteBackground = (l: Loop, since: number | null): boolean => background(l, since).some((step) => !isDaemonStep(l, step));
/** The call a step waits on the person for (a step at 9), or null: its tool and what it asks. */
const asking = (l: Loop, since: number | null): { tool: string; note: string | null } | null => {
  const s = l.steps.find((x) => x.status === WAITING && ours(x, since));
  const d = s && l.tools.get(s.idx)?.detail;
  return s ? { tool: d?.tool ?? 'a tool', note: d ? askNote(d) : null } : null;
};
/** What a person is asked, as opencode-reporter notes it: a question's text, else the tool and its command or path. */
function askNote(d: ToolDetail): string | null {
  const args = safe(() => JSON.parse(d.input) as Record<string, unknown>) ?? {};
  const one = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  if (d.tool === 'ask_question') {
    const first: unknown = Array.isArray(args.questions) ? args.questions[0] : null;
    return clipFreeText(one(first && typeof first === 'object' ? (first as Record<string, unknown>).question : null), LIMITS.waitNote) || null;
  }
  const arg = one(args.CommandLine ?? args.Path);
  return arg ? `${clip(d.tool, 40)}(${clipFreeText(arg, 117)})` : clip(d.tool, LIMITS.waitNote);
}
const working = (l: Loop, since: number | null): boolean => underway(l, since) || asking(l, since) !== null || hasFiniteBackground(l, since);
const toolOpen = (l: Loop, since: number | null): boolean => l.steps.some((x) => x.type === TOOL && (x.status === RUNNING || x.status === WAITING) && x.idx > lastEnd(l) && ours(x, since));

// ---- one session: a root conversation and its subagents ------------------------------------------------------------------------

interface Session extends GitHeld {
  id: string;
  loops: Map<string, Loop>;
  holder: Holder;
  done: boolean;
  dirty: boolean;
  transport: Transport;
  sent: string | null;
  gitAt: number;
  /** Each subagent's task excerpt (already clipped and redacted), by its conversation, from the call that started it. */
  tasks: Map<string, string>;
}

const sessions = new Map<string, Session>();
let machine: MachineInfo;
/** The conversations running `agy` processes hold, from the last scan and the one before it. */
let held = new Map<string, Holder>();
let heldBefore = new Map<string, Holder>();
let scanned = false;
/** The start of the process holding a loop now (ours): the session's holder for the main loop; a subagent's own, or none. */
function heldSince(s: Session, l: Loop): number | null {
  if (l.id === s.id) return s.holder.started;
  const h = held.get(l.id) ?? heldBefore.get(l.id);
  return h ? h.started : Infinity;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const agentOf = (s: Session, l: Loop) => (l.id === s.id ? null : clip(l.id, LIMITS.id));
/** An event, its text clipped and redacted as codex-reporter's are (mapping.ts `event`). */
const event = (s: Session, e: ActivityEvent) => {
  s.transport.push([{ ...e, text: clip(e.text.replace(/\s+/g, ' ').trim(), LIMITS.text) }]);
  s.dirty = true;
};
/** A call's detail once its row is done with: its texts dropped, so a long session does not hold every input it ever had. */
const lean = (d: ToolDetail): ToolDetail => ({ ...d, input: '', output: null, error: null });
const queue = (s: Session, r: QueuedRow[]) => {
  if (capture !== 'off' && r.length) {
    s.transport.pushRows(r);
    s.dirty = true;
  }
};

/** The live feed (opencode-reporter fleet.ts `entry`): entries kept only while the last reply's `watch` lists the loop. */
const watched = (s: Session, l: Loop) => activityFeed && s.transport.watch.includes(agentOf(s, l) ?? MAIN_LOOP);
function feed(s: Session, l: Loop, e: ActivityEntry): void {
  if (watched(s, l)) l.activity = [...l.activity, { ...e, text: clip(e.text, LIMITS.activityText) }].slice(-LIMITS.activityEntries);
}
/**
 * A call as the feed shows it, as codex-reporter's does: its summary only, never the whole command (summarizeCall finds
 * Antigravity's command and path under the names it reads).
 */
function callEntry(d: ToolDetail): ActivityEntry {
  const args = safe(() => JSON.parse(d.input) as Record<string, unknown>) ?? {};
  const shown = typeof args.CommandLine === 'string' ? { command: args.CommandLine } : typeof args.Path === 'string' ? { path: args.Path } : args;
  return { at: d.t0 ?? Date.now(), kind: 'tool', text: summarizeCall(d.tool, shown), id: d.callId };
}

/** An `update_steps` call's steps as the plan (`pending`, `in_progress`, `done`; anything else pending). */
function planOf(args: Record<string, unknown>): PlanStep[] | null {
  if (!Array.isArray(args.steps)) return null;
  return (args.steps as unknown[]).slice(0, LIMITS.planSteps).flatMap((x, i) => {
    const step = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    if (typeof step.title !== 'string' || !step.title.trim()) return [];
    const state = step.status === 'in_progress' ? 'active' : step.status === 'done' ? 'done' : 'pending';
    return [{ id: String(i + 1), text: clip(step.title, LIMITS.text), activeText: null, state, ownerAgentId: null, ownerLabel: null }];
  });
}

/** Reads a loop's new transcript lines into its numbers and its record (turns, requests, compactions); the bytes read. */
function readTranscript(s: Session, l: Loop, db: Db, now: number, budget: number): number {
  const st = safe(() => fs.statSync(l.tail.path));
  if (!st) {
    if (!l.caughtUp) {
      l.caughtUp = true;
      s.dirty = true;
    }
    return 0;
  }
  if (l.tail.ino !== null && st.ino === l.tail.ino) {
    if (st.size === l.tail.offset) {
      if (!l.caughtUp) {
        l.caughtUp = true;
        s.dirty = true;
      }
      return 0;
    }
    if (budget <= 0 && st.size > l.tail.offset) {
      if (l.caughtUp) {
        l.caughtUp = false;
        s.dirty = true;
      }
      return 0;
    }
  }
  const before = l.tail.offset;
  const lines = l.tail.read(budget).map((x) => entry(x.text, x.at));
  const caughtUp = l.tail.caughtUp();
  if (caughtUp !== l.caughtUp || l.tail.offset !== before || lines.length > 0) s.dirty = true;
  l.caughtUp = caughtUp;
  const agentId = agentOf(s, l);
  const out: QueuedRow[] = [];
  let lastAnswer: string | null = null;
  for (const e of lines) {
    if (typeof e === 'string') problem(`line:${l.id}:${e}`, `conversation ${l.id}'s transcript has ${e}: it is not counted`);
    if (e === null || typeof e === 'string') continue;
    const taken = `${String(e.step)}:${e.kind}:${e.created === null ? `@${String(e.at)}` : String(e.created)}`;
    if (l.taken.has(taken)) continue;
    l.taken.add(taken);
    const live = (e.created ?? now) >= now - LIVE_WINDOW_MS - 1000;
    // A live line's times from its step's own row, where that row is the same step (a rewound one is not).
    const step = live ? dbRead(l, () => db.step(e.step, false)) : null;
    const same = step?.created != null && e.created !== null && Math.floor(step.created / 1000) === Math.floor(e.created / 1000);
    const t0 = (same ? step.created : e.created) ?? now;
    const t1 = same && e.kind !== 'prompt' ? step.completed : null;
    if (l.started === null && agentId !== null && live)
      event(s, { id: `${s.id}:${l.id}:spawn`, t: t0, kind: 'spawn', agentId, text: `spawned ${clip(l.summary?.agent ?? 'subagent', 60)}`, data: { kind: 'subagent' } });
    l.started ??= t0;
    l.lastActivity = Math.max(l.lastActivity ?? 0, t1 ?? t0);
    const id = `${l.id}:${String(e.at)}`;
    if (e.kind === 'prompt') {
      if (agentId === null) {
        l.promptName ??= promptName(e.content, 80);
        l.lines.push({ kind: 'prompt', id, step: e.step, created: e.created, content: capture === 'full' ? rawText(e.content) : '' });
      } else {
        l.promptExcerpt ??= excerpt(e.content);
      }
      continue;
    }
    const { model, effort } = e.kind === 'response' ? modelOf(e.model) : { model: null, effort: null };
    if (model) [l.model, l.effort] = [model, effort];
    // A compaction that hits the prompt cache runs on the loop's active model; without cache hits or a known model it stays unknown.
    const attributed = model ?? (e.kind === 'compaction' && e.tokens && e.tokens.cacheRead > 0 ? l.model : null);
    if (e.tokens) {
      const counted = attributed ?? UNKNOWN_MODEL;
      const tier = e.tokens.input + e.tokens.cacheRead > longLine(counted) ? 'long' : 'std';
      const key = `${counted}\u0000${tier}`;
      const u = l.usage.get(key) ?? { model: clip(counted, 120), tier, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } };
      u.tokens.input += e.tokens.input;
      u.tokens.output += e.tokens.output;
      u.tokens.cacheRead += e.tokens.cacheRead;
      l.usage.set(key, u);
      // Antigravity's own context figure: input, cached and output of its last request.
      l.context = e.tokens.input + e.tokens.cacheRead + e.tokens.output;
    }
    // A compaction is a model request too (it has its tokens and its row), counted with the rest; the context after it is
    // unknown until the next request says it.
    l.requests++;
    if (e.kind === 'compaction') {
      l.context = null;
      l.checkpoints.push({ step: e.step, at: t0 });
    } else {
      for (const c of e.calls) {
        l.calls++;
        l.lastTool = c.name;
        l.counts.set(c.name, (l.counts.get(c.name) ?? 0) + 1);
        if (c.name === 'update_steps') l.plan = planOf(c.args) ?? l.plan;
      }
    }
    if (e.kind === 'response' && e.content.trim()) {
      if (agentId !== null) lastAnswer = e.content;
      if (live) feed(s, l, { at: t0, kind: 'text', text: activityText(e.content) });
    }
    // A subagent's request row goes when its line is live; the main loop's lines wait for their turn (settle).
    if (agentId !== null && !live) continue;
    const row: QueuedRow = { id, kind: 'request', agentId, t0, t1, model: attributed && clip(attributed, 120), effort, tokens: e.tokens && { ...e.tokens, cacheWrite: 0 }, stop: null, ...rawOf(capture, { message: e.content, thinking: e.thinking }) };
    if (agentId !== null) out.push(row);
    else l.lines.push({ kind: 'request', id, step: e.step, created: e.created, row });
  }
  if (lastAnswer !== null) l.answerExcerpt = excerpt(lastAnswer);
  queue(s, out);
  return Math.max(0, l.tail.offset - before);
}

/**
 * A command's own output, which Codex keys its issues by: Antigravity's result without its fixed first line, "no output" empty,
 * and a long one's preview without the notice before it.
 */
const commandOutput = (text: string) => text.replace(TRUNCATED, '').replace(/^(?:Duration: [^\n]*\n)?Command exited with code -?\d+\.\n\n(?:Command output:\n|No output from the command\.\s*$)/, '');

/**
 * Antigravity's own sentence for a call the person refused, read as `denied` because no structured field says so, as the
 * Claude plugin and opencode-reporter read their harness's: the call fails with it, and the run goes on or ends.
 */
const USER_DENIED = /^permission check failed for [\s\S]*?: user denied permission/;

/**
 * A finished tool step's row: its outcome by its status and exit code; `denied` when a pre-tool hook denied
 * it (its decision field), the person refused it (Antigravity's sentence), or its execution ended there, cancelled.
 */
function toolRow(s: Session, l: Loop, d: ToolDetail, status: number, idx: number): QueuedRow {
  const refused = d.decision === 'deny' || USER_DENIED.test(d.error ?? '') || l.execs.some((e) => e.last === idx && e.reason === USER_CANCELLED);
  const denied = status === ERROR && refused;
  const shell = d.tool === 'run_command';
  // A finished command whose exit code is not known has no outcome: unknown, never `ok`; logged once per shape of its result (its
  // first three words, numbers masked), with the first call of that shape.
  const unknownExit = shell && status === DONE && d.exit === null;
  const shape = (d.output ?? '').replace(TRUNCATED, '').trim().split(/\s+/, 3).join(' ').replace(/\d+/g, 'N');
  if (unknownExit) problem(`exit:${shape}`, `a finished command with no exit code (conversation ${l.id}, call ${d.callId}): its outcome is not known`);
  const outcome: ToolOutcome | null =
    status === DONE ? (unknownExit ? null : d.exit ? 'failed' : 'ok') : status === ERROR ? (denied ? 'denied' : 'failed') : status === CANCELLED ? 'interrupted' : null;
  const error = outcome !== 'failed' ? '' : shell ? commandOutput(d.error ?? d.output ?? '') : (d.error ?? d.output ?? '');
  const key = errorKey(d.tool, error, shell);
  // Not known: a command cancelled (its exit code is mostly -1), still running in the background, or whose result does not say.
  const line = shell && !denied ? safe(() => JSON.parse(d.input) as Record<string, unknown>)?.CommandLine : null;
  const checks = typeof line === 'string' ? checksOf(line, status === CANCELLED ? null : exitPassed(d.exit)) : [];
  return {
    id: `${l.id}:${d.callId}`,
    kind: 'tool',
    agentId: agentOf(s, l),
    t0: d.t0 ?? d.t1 ?? Date.now(),
    t1: outcome === null ? null : d.t1,
    tool: clip(d.tool, 120),
    outcome,
    exit: d.exit,
    callHash: callHash(d.tool, d.input),
    errorHash: key && sha256(key),
    ...(checks.length > 0 ? { checks } : {}),
    ...rawOf(capture, { input: d.input, output: d.error ?? d.output ?? undefined }),
  };
}

/**
 * Reads a loop's database when it changed: its steps, the tool steps that changed (their results are read when sent), and the
 * executions that ended since. False when it could not be read, so nothing is settled on an old read.
 */
function readDb(s: Session, l: Loop, db: Db, now: number): boolean {
  const stamp = dbStamp(l.id);
  if (stamp === l.stamp) return true;
  const read = dbRead(l, () => db.steps());
  if (!read) return false;
  for (const x of read.steps) {
    if (!KNOWN_TYPES.has(x.type)) problem(`type:${String(x.type)}`, `an unknown step type ${String(x.type)} (conversation ${l.id}, step ${String(x.idx)})`);
    if (!KNOWN_STATUSES.has(x.status)) problem(`status:${String(x.status)}`, `an unknown step status ${String(x.status)} (conversation ${l.id}, step ${String(x.idx)})`);
  }
  for (const e of read.execs) if (!KNOWN_REASONS.has(e.reason)) problem(`reason:${String(e.reason)}`, `an unknown end reason ${String(e.reason)} (conversation ${l.id}, execution ${String(e.idx)}): the turn's end is not known`);
  if (read.unparsed) problem(`execs:${l.id}`, `conversation ${l.id} has execution rows that do not parse: their turns' ends are not known`);
  l.steps = read.steps;
  l.execs = read.execs;
  l.settled = '';
  s.dirty = true;
  // Drop stale tool and handled entries for steps removed or replaced by a rewind.
  const stepByIdx = new Map<number, Step>();
  for (const step of l.steps) stepByIdx.set(step.idx, step);
  for (const idx of l.tools.keys()) {
    const step = stepByIdx.get(idx);
    const prev = l.handled.get(idx);
    if (!step || step.type !== TOOL || (prev !== undefined && !prev.endsWith(`:${step.born}`))) l.tools.delete(idx);
  }
  for (const idx of l.handled.keys()) {
    const step = stepByIdx.get(idx);
    const prev = l.handled.get(idx)!;
    if (!step || !prev.startsWith(`${String(step.type)}:`) || !prev.endsWith(`:${step.born}`)) l.handled.delete(idx);
  }
  const since = now - LIVE_WINDOW_MS;
  const agentId = agentOf(s, l);
  // A step is handled once its reads succeed; one that failed is read again on the next pass, the stamp kept old until then.
  let whole = true;
  for (const step of l.steps) {
    const key = `${String(step.type)}:${String(step.status)}:${step.born}`;
    if (l.handled.get(step.idx) === key) continue;
    if (step.type !== TOOL) {
      l.handled.set(step.idx, key);
      continue;
    }
    const meta = dbRead(l, () => db.step(step.idx, false));
    if (!meta) {
      whole = false;
      continue;
    }
    const detail = meta.tool;
    if (!detail) continue;
    const was = l.tools.get(step.idx);
    const same = was?.detail.callId === detail.callId;
    // A call that ended before the live window is old: no event or feed entry (hermes-reporter's rule), and a subagent's has no row
    // (history, decided at first sight); one still running then is not. The main loop's calls go with their turn (sendCalls).
    const old = !ACTIVE.has(step.status) && (detail.t1 ?? detail.t0 ?? 0) < since;
    const history = agentId === null ? null : same ? was.history : old;
    const live = history !== true;
    l.handled.set(step.idx, key);
    l.tools.set(step.idx, { detail: history ? lean(detail) : detail, status: step.status, history, sent: (same && was.sent) || history === true });
    if (live) l.lastActivity = Math.max(l.lastActivity ?? 0, detail.t1 ?? detail.t0 ?? 0);
    if (!same && !old) feed(s, l, callEntry(detail));
    if (step.status === WAITING && live) {
      const note = askNote(detail);
      event(s, { id: `${s.id}:${l.id}:wait:${detail.callId}`, t: detail.t0 ?? now, kind: 'wait', agentId, text: note ? `waiting on you: ${note}` : 'waiting on you', data: null });
    }
    if (!same && !old && (detail.tool === 'write_file' || detail.tool === 'edit_file')) {
      const file = safe(() => JSON.parse(detail.input) as Record<string, unknown>)?.Path;
      if (typeof file === 'string' && path.isAbsolute(file))
        event(s, { id: `${s.id}:${l.id}:edit:${detail.callId}`, t: detail.t0 ?? now, kind: 'edit', agentId, text: `editing ${path.basename(file)}`, data: { path: clip(file, LIMITS.path) } });
    }
  }
  if (whole) l.stamp = stamp;
  return true;
}

/** When an execution ended: its last step's completed time. */
function endOf(l: Loop, db: Db, e: Execution, now: number): number {
  const last = dbRead(l, () => db.step(e.last, false));
  return last?.completed ?? last?.created ?? now;
}

type Span = { key: string; t: number | null; exec: Execution | undefined; open: boolean; last: number | null };
/**
 * The main loop's turns by step, the one place they are formed, a turn being one of Antigravity's executions: each one's key
 * (its first prompt's step and birth: a prompt rewound to is a turn of its own), last execution (wake-ups included), whether a
 * step of it is under way, asking or running in the background, and newest step's time. A prompt joins the turn before it
 * while no execution has ended in it (a steer); the holding process's first prompt after an earlier process's turn opens its
 * own (that one was killed, and Antigravity writes no end for it).
 * Which of the two is decided once and kept, as things stand once a scan made after the prompt has named the holder (with no
 * start from `ps`, it joins): until then there are no turns (null); at the session's end, as things stand.
 */
function turnsOf(l: Loop, h: Holder, ending: boolean): Map<number, Span> | null {
  const end = lastEnd(l);
  const endsAt = new Map(l.execs.map((e) => [e.last, e]));
  const of = new Map<number, Span>();
  let sp: Span | undefined;
  for (const x of l.steps) {
    const key = `${String(x.idx)}:${x.born}`;
    if (x.type === PROMPT && sp && !sp.exec && !l.opens.has(key)) {
      if (!ending && x.t !== null && x.t >= h.seen) return null;
      l.opens.set(key, h.started !== null && sp.t !== null && x.t !== null && sp.t < h.started && x.t >= h.started);
    }
    if (x.type === PROMPT && (!sp || sp.exec || l.opens.get(key))) sp = { key, t: x.t, exec: undefined, open: false, last: null };
    if (!sp) continue;
    of.set(x.idx, sp);
    sp.exec = endsAt.get(x.idx) ?? sp.exec;
    sp.open ||= ours(x, h.started) && (ACTIVE.has(x.status) || (x.idx > end && x.type !== ERROR_MESSAGE));
    if (x.t !== null) sp.last = Math.max(sp.last ?? x.t, x.t);
  }
  return of;
}

/**
 * What the reads of the pass settle: the loop's end time; the `fail` event; which compactions were asked for (their execution
 * ended on them) and which the context filling made (the loop went on from them). Then, once the turns can be formed,
 * each main-loop turn, decided once, when first seen: history when it ended before the live window (its last execution; a killed
 * run's, which has none, its newest step), its prompts, requests and calls going with it; each turn's end once no step of it is
 * under way, asking or running in the background, sent again when a wake-up moves it; and the calls (sendCalls).
 */
function settle(s: Session, l: Loop, db: Db, now: number, ending = false): void {
  const key = `${String(l.tail.offset)}:${String(heldSince(s, l))}`;
  if (key === l.settled && !ending) return;
  l.settled = key;
  const since = now - LIVE_WINDOW_MS;
  const agentId = agentOf(s, l);
  const newest = l.execs.at(-1);
  const lastStepBorn = newest ? (l.steps.find((x) => x.idx === newest.last)?.born ?? '') : '';
  const newestKey = newest ? `${String(newest.idx)}:${String(newest.last)}:${String(newest.reason)}:${lastStepBorn}` : '';
  if (!newest) l.newestKey = '';
  else if (newestKey !== l.newestKey) {
    l.newestKey = newestKey;
    l.endedAt = endOf(l, db, newest, now);
    l.lastActivity = Math.max(l.lastActivity ?? 0, l.endedAt);
    s.dirty = true;
    if (agentId === null && newest.reason === FAILED && l.endedAt >= since) {
      const failId = lastStepBorn ? `${String(newest.idx)}:${String(newest.last)}:${lastStepBorn}` : `${String(newest.idx)}:${String(newest.last)}`;
      event(s, { id: `${s.id}:main:fail:${failId}`, t: l.endedAt, kind: 'fail', agentId: null, text: 'turn ended with an error', data: { category: 'error' } });
    }
  }
  l.checkpoints = l.checkpoints.filter((c) => {
    const manual = l.execs.some((e) => e.last === c.step && e.reason === COMPACTION_ENDED);
    if (!manual && !l.steps.some((x) => x.idx > c.step)) return true;
    if (!manual) {
      l.blowouts++;
      s.dirty = true;
    }
    if (c.at >= since)
      event(s, { id: `${s.id}:${l.id}:compact:${String(c.step)}`, t: c.at, kind: manual ? 'compact' : 'blow', agentId, text: manual ? 'manual compaction' : `context compacted (#${String(l.blowouts)})`, data: manual ? { trigger: 'manual' } : { kind: 'auto-compact', tokensBefore: null, tokensAfter: null } });
    return false;
  });
  const of = agentId === null ? turnsOf(l, s.holder, ending) : new Map<number, Span>();
  // A prompt whose turn is not known yet: the turns' rows wait for the next scan, tried again on each pass until then.
  if (!of) {
    l.settled = '';
    return;
  }
  const out: QueuedRow[] = [];
  for (const sp of new Set(of.values())) {
    if (l.fates.has(sp.key)) continue;
    const end = sp.open ? null : sp.exec ? endOf(l, db, sp.exec, now) : sp.last;
    l.fates.set(sp.key, end !== null && end < since ? 'history' : 'due');
  }
  // Each line with its turn: a prompt makes or joins its row, a request follows it. A line whose step is another step now or is
  // gone below the newest was rewound away; one ahead of the database waits, and at the session's end was rewound
  // away too; a failed read is tried on the next pass.
  const top = l.steps.at(-1)?.idx ?? -1;
  const steps = new Map(l.steps.map((x) => [x.idx, x]));
  l.lines = l.lines.filter((h) => {
    const x = steps.get(h.step);
    if (!x) return h.step > top && !ending;
    const sp = of.get(h.step);
    const fate = sp && l.fates.get(sp.key);
    if (!sp || fate === 'history' || (x.t !== null && h.created !== null && Math.floor(x.t / 1000) !== Math.floor(h.created / 1000))) return false;
    if (h.kind === 'request') {
      const own = fate === 'sent' && dbRead(l, () => db.step(h.step, false));
      if (own) out.push({ ...h.row, t0: x.t ?? h.row.t0, t1: own.completed });
      else if (own === null) l.stamp = '';
      return !own;
    }
    if (fate === 'due') l.turns = [...l.turns, { key: sp.key, row: { id: h.id, kind: 'turn' as const, agentId, t0: x.t ?? h.created ?? now, t1: null, end: null }, exec: null, prompt: undefined }].slice(-TURNS_KEPT);
    l.fates.set(sp.key, 'sent');
    const turn = l.turns.find((t) => t.key === sp.key);
    if (turn) {
      if (capture === 'full' && h.content) turn.prompt = joinRaw(turn.prompt, h.content);
      out.push((turn.row = { ...turn.row, ...rawOf(capture, { prompt: turn.prompt }) }));
    }
    return false;
  });
  for (const sp of new Set(of.values())) {
    const t = l.turns.find((x) => x.key === sp.key);
    if (!t || !sp.exec || sp.open || sp.exec.idx === t.exec) continue;
    t.exec = sp.exec.idx;
    out.push((t.row = { ...t.row, t1: endOf(l, db, sp.exec, now), end: ENDS[sp.exec.reason] ?? null }));
  }
  queue(s, out);
  sendCalls(s, l, db, of, ending);
  // Rows of steps the database still has, waiting when the session ends, found no turn row to go with: said, not dropped silently.
  const left = ending && agentId === null ? l.lines.length + [...l.tools.values()].filter((t) => !t.sent).length : 0;
  if (left) problem(`unsent:${l.id}`, `conversation ${l.id}: ${String(left)} of its rows were not sent, as no turn row of theirs was`);
}

/**
 * A loop's finished calls, each sent once its loop moved past it or its execution ended there, so a refusal is known:
 * the main loop's with their turn, a subagent's unless history. When the session ends, its open ones go too, with no outcome.
 */
function sendCalls(s: Session, l: Loop, db: Db, of: Map<number, Span>, ending: boolean): void {
  const end = lastEnd(l);
  const top = l.steps.at(-1)?.idx ?? -1;
  const out: QueuedRow[] = [];
  for (const [idx, t] of l.tools) {
    const fate = l.fates.get(of.get(idx)?.key ?? '');
    if (!t.sent && (t.history ?? (!fate || fate === 'history'))) [t.sent, t.detail] = [true, lean(t.detail)];
    const open = ACTIVE.has(t.status);
    if (t.sent || (t.history === null && fate !== 'sent') || (!ending && (open || (idx >= top && idx > end)))) continue;
    const full = open ? null : dbRead(l, () => db.step(idx, true));
    if (!open && !full?.tool) l.stamp = '';
    if (!open && !full?.tool && !ending) continue;
    const detail = full?.tool ?? t.detail;
    const task = detail.child && safe(() => JSON.parse(detail.input) as Record<string, unknown>)?.Prompt;
    if (detail.child && typeof task === 'string') {
      const next = excerpt(task);
      if (next && s.tasks.get(detail.child) !== next) {
        s.tasks.set(detail.child, next);
        s.dirty = true;
      }
    }
    const row = toolRow(s, l, detail, open ? RUNNING : t.status, idx);
    [t.sent, t.detail] = [true, lean(detail)];
    if (row.outcome === 'failed') {
      l.failures++;
      s.dirty = true;
    } else if (row.outcome === 'ok' && l.failures !== 0) {
      l.failures = 0;
      s.dirty = true;
    }
    const entry = l.activity.find((x) => x.id === detail.callId);
    if (entry) {
      Object.assign(entry, { done: true }, row.outcome === 'failed' || row.outcome === 'denied' ? { failed: true } : {}, row.exit !== null ? { exitCode: row.exit } : {});
      s.dirty = true;
    }
    out.push(row);
  }
  queue(s, out);
}

// ---- the report ------------------------------------------------------------------------------------------------------------------

/** Usage over `loops` once each transcript is read to its end; absent, unknown, until then. */
function usageField(loops: Loop[]): { usageByModel?: ModelUsage[] } {
  if (!loops.every((l) => l.caughtUp)) return {};
  const all = new Map<string, ModelUsage>();
  for (const l of loops)
    for (const [k, u] of l.usage) {
      const t = all.get(k)?.tokens;
      all.set(k, { ...u, tokens: t ? { ...t, input: t.input + u.tokens.input, output: t.output + u.tokens.output, cacheRead: t.cacheRead + u.tokens.cacheRead } : { ...u.tokens } });
    }
  return { usageByModel: [...all.values()].slice(0, LIMITS.usageModels) };
}
function contextOf(l: Loop): ContextFill {
  if (l.context === null) return NO_CONTEXT;
  const window = windowOf(l.model);
  return { tokens: l.context, window, percent: window ? Math.round((l.context / window) * 1000) / 10 : null };
}
const countsOf = (l: Loop) => Object.fromEntries([...l.counts].slice(0, LIMITS.toolNames).map(([k, n]) => [clip(k, 120), n]));

/**
 * A subagent: running while it works; aborted when it was cut off, its work left open by a process now gone (the session ended
 * under it, or an earlier process made it) or a call of it cancelled by the process that opened the conversation again, which
 * leaves no completed time (one cancelled while its process runs has one); else by how its last execution ended.
 */
function agentReport(s: Session, l: Loop): AgentReport {
  const reason = l.execs.at(-1)?.reason;
  const since = heldSince(s, l);
  const cut = (working(l, null) && (s.done || !working(l, s.holder.started))) || [...l.tools.values()].some((t) => t.status === CANCELLED && t.detail.t1 === null);
  const status: AgentStatus = !s.done && working(l, since) ? 'running' : cut || reason === USER_CANCELLED ? 'aborted' : reason === FAILED ? 'failed' : 'done';
  const parent = l.summary?.parent ?? s.id;
  return {
    id: clip(l.id, LIMITS.id),
    parentId: parent === s.id ? null : clip(parent, LIMITS.id),
    kind: 'subagent',
    type: clip(l.summary?.agent ?? 'subagent', LIMITS.short),
    name: null,
    description: '',
    model: l.model && clip(l.model, LIMITS.short),
    effort: l.effort,
    effortSource: l.effort ? 'observed' : 'unknown',
    status,
    // Sent only once its transcript has a line (buildReport), so its start is known.
    startedAt: l.started!,
    endedAt: status === 'running' ? null : (l.endedAt ?? l.lastActivity),
    context: contextOf(l),
    costUsdEst: null,
    ...usageField([l]),
    skills: [],
    lastTool: l.lastTool && clip(l.lastTool, 120),
    toolCalls: l.calls,
    toolCounts: countsOf(l),
    steps: { done: l.requests, total: null },
    blowouts: l.blowouts,
    toolFailures: l.failures,
    failure: null,
    promptExcerpt: s.tasks.get(l.id) || l.promptExcerpt || '',
    answerExcerpt: l.answerExcerpt,
    ...(l.activity.length ? { activity: l.activity.map((e) => ({ ...e })) } : {}),
    lastActivityAt: l.lastActivity,
    toolOpen: status === 'running' && toolOpen(l, since),
    backgroundWaiting: status === 'running' && !underway(l, since) && asking(l, since) === null && hasFiniteBackground(l, since),
  };
}

/** The session as Antigravity has it: asking, working, idle on background work, idle; done once no `agy` holds it. */
function buildReport(s: Session, now: number): Report | null {
  const root = s.loops.get(s.id);
  if (!root || root.started === null) return null;
  const loops = [...s.loops.values()];
  const children = loops.filter((l) => l !== root).sort((a, b) => (a.started ?? 0) - (b.started ?? 0));
  const since = s.holder.started;
  const ask = s.done ? null : (asking(root, since) ?? children.map((c) => asking(c, heldSince(s, c))).find((a) => a !== null) ?? null);
  const running = !s.done && !ask && underway(root, since);
  const tasks: BackgroundTask[] = [
    ...background(root, since).map((step): BackgroundTask => {
      // Named by its own tool: a `schedule` call waits to wake the loop, a `run_command` runs a command.
      const tool = root.tools.get(step.idx)?.detail.tool ?? 'a tool';
      return { type: tool === 'schedule' ? 'wakeup' : tool === 'run_command' ? 'shell' : 'other', description: clip(tool, LIMITS.backgroundDescription), status: 'running' };
    }),
    ...children.filter((c) => working(c, heldSince(s, c))).map((c): BackgroundTask => ({ type: 'agent', description: clip(c.summary?.agent ?? 'subagent', LIMITS.backgroundDescription), status: 'running' })),
  ].slice(0, LIMITS.backgroundTasks);
  const onBackground = !s.done && !ask && !running && tasks.length > 0;
  return {
    v: 1,
    sentAt: now,
    provider: PROVIDER,
    reporter: { name: reporterOf(PROVIDER), version: VERSION, engineVersion: null, hostSurface: s.holder.surface },
    machine,
    session: {
      id: s.id,
      name: displayName(s.id, shortName(root.summary?.title, 80) || root.promptName || null, s),
      status: s.done ? 'done' : running ? 'running' : 'waiting',
      waitReason: s.done || running || onBackground ? null : ask ? (ask.tool === 'ask_question' ? 'input' : 'permission') : 'idle',
      waitNote: ask && ask.note,
      endReason: s.done ? 'other' : null,
      resumeId: s.id,
      startedAt: root.started,
      cwd: root.summary?.cwd ?? '',
      projectRoot: s.projectRoot,
      repoName: s.repoName,
      git: s.git,
      model: root.model && clip(root.model, 120),
      effort: root.effort,
      context: contextOf(root),
      costUsd: null,
      ...usageField(loops),
      rateLimits: [],
      blowouts: root.blowouts,
      toolFailures: root.failures,
      plan: root.plan ? { title: null, source: 'TodoWrite', steps: root.plan } : null,
      loop: { skills: [], lastTool: root.lastTool && clip(root.lastTool, 120), toolCalls: root.calls, toolCounts: countsOf(root), steps: { done: root.requests, total: null } },
      files: s.files,
      attached: null,
      ...(onBackground ? { background: { tasks, wakeAt: null } } : {}),
      activityFeed,
      ...(root.activity.length ? { activity: root.activity.map((e) => ({ ...e })) } : {}),
      respond: { level: 'off', accepts: [], limits: ['observe-only'] },
      lastActivityAt: root.lastActivity,
      toolOpen: !s.done && toolOpen(root, since),
    },
    agents: children.filter((c) => c.started !== null).slice(-LIMITS.agents).map((c) => agentReport(s, c)),
    events: [],
  };
}

// ---- the pass ---------------------------------------------------------------------------------------------------------------------

/** Posts a session's report when due: a live one when it changed or for the heartbeat; a final one until the server took it and its rows. */
async function send(s: Session, now: number): Promise<void> {
  if (s.transport.inFlight || (!s.dirty && !s.done && s.sent !== null && !s.transport.ready(now, false))) return;
  const report = buildReport(s, now);
  if (!report) {
    if (s.done) sessions.delete(s.id);
    s.dirty = false;
    return;
  }
  const body = JSON.stringify({ ...report, sentAt: 0 });
  const changed = body !== s.sent;
  if (s.done && !changed && !s.transport.queue.length && !s.transport.rowsPending()) {
    sessions.delete(s.id);
    if (saved.gitBases[s.id]) {
      delete saved.gitBases[s.id];
      saved.save();
    }
    return;
  }
  if (!s.transport.ready(now, changed)) {
    if (!changed) s.dirty = false;
    return;
  }
  s.dirty = false;
  if ((await s.transport.send((events) => ({ ...report, events }), now)) !== 'later') s.sent = body;
  else if (changed) s.dirty = true;
}

/** The root of a conversation, by the summaries' parent links. */
function rootOf(id: string, summaries: Map<string, Summary>): string {
  let cur = id;
  for (let i = 0; i < 32; i++) {
    const p = summaries.get(cur)?.parent;
    if (!p) break;
    cur = p;
  }
  return cur;
}

/** Root and children indices built once per summaries snapshot, so ticks do not re-scan every summary per session. */
let indexedSummaries: Map<string, Summary> | null = null;
let rootById = new Map<string, string>();
let childrenByRoot = new Map<string, [string, Summary][]>();
function indexSummaries(summaries: Map<string, Summary>): void {
  if (summaries === indexedSummaries) return;
  indexedSummaries = summaries;
  rootById = new Map();
  childrenByRoot = new Map();
  for (const [id, sum] of summaries) {
    const root = rootOf(id, summaries);
    rootById.set(id, root);
    let list = childrenByRoot.get(root);
    if (!list) {
      list = [];
      childrenByRoot.set(root, list);
    }
    list.push([id, sum]);
  }
}

/**
 * One pass. The sessions: each conversation of Antigravity's own list (the summaries) that a running `agy` holds, by itself or
 * through a subagent, taken to its root by the list's parent links, in the last scan or the one before it, so one scan that missed it ends
 * nothing; one not yet listed waits for its row, so a subagent never shows as a session of its own. Each conversation of each is
 * read on and each report sent when due. A session no `agy` holds any more is read one last time, whatever the pass's budget,
 * so what agy wrote just before it exited is in; then it is done: its open calls go out with no outcome, then its final report.
 */
function tick(): void {
  if (!scanned) return;
  const now = Date.now();
  let summaries: Map<string, Summary>;
  try {
    summaries = readSummaries();
    storeProblem.passed();
  } catch (err) {
    storeProblem.now(`${APP} cannot be read: ${(err as Error).message}`);
    return;
  }
  indexSummaries(summaries);
  const roots = new Map<string, Holder>();
  for (const scan of [held, heldBefore])
    for (const [id, h] of scan) {
      const root = rootById.get(id);
      if (root !== undefined && !roots.has(root)) roots.set(root, h);
    }
  for (const [id, holder] of roots) {
    let s = sessions.get(id);
    if (!s || s.done) {
      // A done session not yet gone keeps its transport, so its final report and rows still go out.
      s = { id, loops: new Map(), holder, done: false, dirty: true, transport: s?.transport ?? new Transport(serverUrl, token, HEARTBEAT_MS, log, NAME, id), sent: null, gitAt: 0, tasks: new Map(), placeCwd: null, projectRoot: null, repoName: null, git: null, files: null, gitBase: null };
      sessions.set(id, s);
    } else if (s.holder.pid !== holder.pid || s.holder.started !== holder.started || s.holder.surface !== holder.surface) {
      s.dirty = true;
    }
    s.holder = holder;
  }
  let budget = READ_BUDGET;
  for (const s of sessions.values()) {
    const ending = !s.done && !roots.has(s.id);
    if (!s.done) {
      for (const [id, sum] of childrenByRoot.get(s.id) ?? []) {
        if (!s.loops.has(id)) {
          s.loops.set(id, newLoop(id, sum));
          s.dirty = true;
        }
      }
      if (!s.loops.has(s.id)) {
        s.loops.set(s.id, newLoop(s.id, null));
        s.dirty = true;
      }
      for (const l of s.loops.values()) {
        const nextSummary = summaries.get(l.id) ?? l.summary;
        if (nextSummary !== l.summary) {
          l.summary = nextSummary;
          s.dirty = true;
        }
        const since = heldSince(s, l);
        if (since !== l.lastHeldSince) {
          l.lastHeldSince = since;
          s.dirty = true;
        }
        const db = new Db(l.id);
        try {
          if (!watched(s, l) && l.activity.length) {
            l.activity = [];
            s.dirty = true;
          }
          budget -= readTranscript(s, l, db, now, ending ? Math.max(budget, READ_BUDGET) : Math.max(0, budget));
          if (readDb(s, l, db, now) || ending) settle(s, l, db, now, ending);
        } finally {
          db.close();
        }
      }
      const cwd = s.loops.get(s.id)!.summary?.cwd;
      if (cwd && (cwd !== s.placeCwd || now - s.gitAt >= GIT_MS)) {
        s.gitAt = now;
        void pollRepo(s, cwd, { saved, id: s.id }).catch((err: Error) => log(`${NAME}: git in ${cwd}: ${err.message}`));
      }
    }
    if (ending) {
      s.done = true;
      s.dirty = true;
    }
    void send(s, now).catch((err: Error) => log(`${NAME}: report: ${err.message}`));
  }
}

let scanning = false;
/** Which conversations agy holds; a scan that cannot be read keeps the last one (said once), so no session ends because of it. */
async function scan(): Promise<void> {
  if (scanning) return;
  scanning = true;
  try {
    const now = await readHeld();
    heldBefore = held;
    held = now;
    // A process `ps` gave no start time for, until it gives one or the process is gone.
    const unknown = new Set([...held.values()].flatMap((h) => (h.started === null ? [`ps:${String(h.pid)}`] : [])));
    for (const key of unknown) problem(key, `ps gave no start time for agy process ${key.slice(3)}: a killed run's steps may read as under way, and a prompt after it may join its turn`);
    for (const key of [...told.keys()]) if (key.startsWith('ps:') && !unknown.has(key)) recovered(key);
    scanProblem.passed();
    scanned = true;
  } catch (err) {
    scanProblem.now(`which conversations agy holds cannot be read now: ${(err as Error).message}`);
  } finally {
    scanning = false;
  }
}

async function main(): Promise<void> {
  try {
    machine = await readMachine();
  } catch (err) {
    log(`${NAME}: stopping: this machine's id cannot be read: ${(err as Error).message}`);
    process.exit(1);
  }
  log(`${NAME} ${VERSION}: reporting ${APP} to ${serverUrl} as ${machine.name}, observe-only, capture ${capture}`);
  if (!token) log(`${NAME}: CODEX_REPORTER_TOKEN is not set; the server will refuse reports if it has an admin secret`);
  await scan();
  setInterval(() => void scan(), HELD_MS);
  setInterval(tick, TICK_MS);
  const stop = () => process.exit(0);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
