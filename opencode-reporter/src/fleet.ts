// OpenCode's sessions folded into SITREP's board sessions. A board session is a root OpenCode session (no
// `parentID`; a fork is a root of its own) and its descendants are its agents. A session is followed from the first event that
// names it, placed by walking `parentID` up (`GET /api/session/:id`); at first sight a new board's descendants are listed
// (`GET /api/session?parentID=`), and a session's events wait until it is read on the connection. Usage and the turn, request and
// tool rows are derived from what OpenCode persisted, at each read, keyed by OpenCode's own ids: the session's info (its totals and
// `time.busy`) and its messages (`GET /api/session/:id/message`), read as OpenCode's own client syncs them; a local OpenCode keeps
// no event log (`oc@fc31a48 core/src/bus.ts:214`, persistence off but in the Cloudflare build). A live event marks its session for
// the next pass's read and carries what no message holds: status, asks, the activity feed and events, the calls and their counts.
// Reads go one at a time, in order. On every `server.connected`, `GET /api/session/active` (execution events that arrive during
// it win, `client/src/solid/data.ts:783-806`), every followed session read again, and the pending permissions and forms of every
// active session and its descendants.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { FormCreated, FormInfo, ModelRef, PermissionAsked, PermissionRequest, SessionInfo, SessionMessageAssistant, SessionMessageAssistantTool, SessionMessageIdle, SessionMessageInfo, SessionMessageToolStateCompleted, SessionMessageToolStateError, SessionStructuredError, TokenUsageInfo } from '@opencode/client';
import { isMessageNotFoundError } from '@opencode/client';
import { errorKey } from '../../server/src/fleet/errorKey.js';
import {
  callHash,
  checksOf,
  exitPassed,
  LIMITS,
  longLine,
  openAsk,
  type ActivityEntry,
  type ActivityEvent,
  type ContextFill,
  type FilesReport,
  type Failure,
  type FailureClass,
  type GitInfo,
  type ModelUsage,
  type PlanStep,
  type TokenCounts,
  type TurnEnd,
} from '../../server/src/fleet/protocol.js';
import { capture } from '../../codex-reporter/src/config.js';
import { LIVE_WINDOW_MS } from '../../codex-reporter/src/mapping.js';
import { activityText, clip, clipFreeText, joinRaw, keptText, rawOf, rawText, summarizeCall, type QueuedRow } from '../../codex-reporter/src/report.js';
import type { Event, Link } from './opencode.js';

/** What a session keeps by id (codex-reporter mapping.ts KEYS_KEPT), activity entries a watched loop keeps, events held, rows sent. */
const KEPT = 500;
const ACTIVITY_KEPT = 20;
const EVENTS_KEPT = 500;
/** How far up `parentID` is walked before a session is taken as a root (OpenCode's own subagent depth is far below it). */
const DEPTH = 32;
/** Characters of a shell call's whole command in its feed entry (ActivityEntry.command), as the Claude reporter cuts one. */
const COMMAND_MAX = 20_000;
const NO_CONTEXT: ContextFill = { tokens: null, window: null, percent: null };
/** A session's todo states as plan steps; `cancelled` is left out (`oc@6f05140 core/src/tool/plugin/todo.ts:14-19`). */
const TODO_STATES: Readonly<Record<string, PlanStep['state']>> = { pending: 'pending', in_progress: 'active', completed: 'done' };
/**
 * Messages per page of a whole read, the route's largest; the newest page of a later read and the older pages that may follow it to
 * meet the messages kept, OpenCode's client's (`client/src/solid/data.ts:94-97`).
 */
const PAGE = 200;
const NEWEST = 20;
const BRIDGE = [20, 40, 140];
/** A turn's end by its `idle` marker's outcome. */
const TURN_END: Readonly<Record<SessionMessageIdle['outcome'], TurnEnd>> = { succeeded: 'answer', failed: 'error', interrupted: 'aborted' };
/**
 * OpenCode's fixed sentences, the only text an outcome is read from (OpenCode gives no flag for these), each
 * stored with type `aborted`: a step it stopped (`oc@fc31a48 core/src/session/runner/step.ts:67`, read as its terminal reads it for
 * "· interrupted", `tui/src/routes/session/index.tsx:2041`), and a call the owner declined (`step.ts:269`).
 */
const STEP_INTERRUPTED = 'Step interrupted';
const DECLINED = 'The user declined this tool call';

type Ev = Exclude<Event, { type: 'server.connected' }>;
type Of<T extends Ev['type']> = Extract<Ev, { type: T }>;

/** A pending form or permission request as its event or its list gives it (the client's types), and when it was seen. */
export type Form = (FormInfo | FormCreated['data']['form']) & { at: number };
export type Perm = (PermissionRequest | PermissionAsked['data']) & { at: number };
/** A request settled in OpenCode since asks.ts last looked: how, for the ask open on it. */
export interface Settled {
  at: number;
  /** `allowed` or `denied` for a permission, the answers joined by "; " for a form; null for a cancelled form. */
  answer: string | null;
  reject: boolean;
  /** Seen by one pass already: asks.ts closes it at the next, after any `location.shutdown` that rejected it has arrived. */
  seen: boolean;
}

/** A call seen live or open in a read: its input for the ask that names it and the feed, its tool for the live counts. */
interface Call {
  tool: string;
  input: Record<string, unknown> | null;
}

/** A message as a session keeps it (Session.msgs): what its turns, the next read and `toolOpen` need, without its content. */
interface Kept {
  id: string;
  type: SessionMessageInfo['type'];
  created: number;
  /** An `idle` marker's outcome. */
  outcome?: SessionMessageIdle['outcome'];
  /** A user message's text, at full capture: its turn's prompt. */
  prompt?: string;
  /** An assistant message OpenCode stopped (its error "Step interrupted"): when it ended. */
  stopped?: number;
  /** Still changing (OpenCode's client's `unsettled`, `client/src/solid/data.ts:211-218`), and a call in it still open. */
  unsettled: boolean;
  open: boolean;
}

/** One OpenCode session: a board's root or one of its descendants. */
export interface Session {
  id: string;
  parentId: string | null;
  rootId: string;
  /** Read since the connection began: its events are applied as they come; until then they wait (event). */
  placed: boolean;
  /** Changed since its last read began, so the next pass reads it (pass); and a read of it under way. */
  due: boolean;
  reading: boolean;
  /** Its messages read through once, so its usage is whole. */
  complete: boolean;
  /** A fork's creation: messages older than it are the ones it copied, which OpenCode's own figures leave out; else 0. */
  forked: number;
  /** Its messages in OpenCode's order, as its reads left them. */
  msgs: Kept[];
  /** `Session.Info.time` as last read: when its latest execution started and its latest finished (`core/src/session/projector.ts:850-873,1080-1084`). */
  busy: number | null;
  idle: number | null;
  title: string | null;
  agent: string | null;
  /** The newest step's model, else the session's own. */
  model: ModelRef | null;
  createdAt: number;
  directory: string;
  subpath: string | null;
  running: boolean;
  outcome: SessionInfo['outcome'] | null;
  endedAt: number | null;
  failure: Failure | null;
  /**
   * Tokens by message, under its model and tier: each step's (its assistant message) and each completed compaction's, set from
   * every read of the message, so none counts twice; kept when a revert removes the message, as OpenCode's total keeps its tokens.
   * `total` is OpenCode's own, `Session.Info.tokens` as last read.
   */
  usage: Map<string, ModelUsage>;
  total: TokenUsageInfo;
  /** The last `step.ended`'s tokens and model, for its context fill. */
  last: { tokens: number; model: ModelRef } | null;
  toolCalls: number;
  toolCounts: Map<string, number>;
  lastTool: string | null;
  /** Failed calls in a row, reset by one that went well. */
  failures: number;
  requests: number;
  calls: Map<string, Call>;
  /** A call open in its messages as last read. */
  toolOpen: boolean;
  blowouts: number;
  answer: string | null;
  lastActivityAt: number | null;
  activity: ActivityEntry[];
}

/** A board session: its root, its descendants, and what its reports carry beyond them. */
export interface Board {
  root: Session;
  members: Set<string>;
  events: ActivityEvent[];
  rows: QueuedRow[];
  /** Each derived row this process queued, by id: what it said. */
  sent: Map<string, string>;
  watched: string[];
  plan: PlanStep[] | null;
  firstPrompt: string | null;
  /** Each descendant's task, the prompt of the `subagent` call that started it. */
  prompts: Map<string, string>;
  endReason: string | null;
  endedAt: number;
  /** The last `location.shutdown` for its folder. */
  shutdownAt: number;
  /** codex-reporter's git reading, kept by main.ts. */
  placeCwd: string | null;
  projectRoot: string | null;
  repoName: string | null;
  git: GitInfo | null;
  files: FilesReport | null;
  gitBase: string | null;
}

const zero = (): ModelUsage['tokens'] => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
/** OpenCode's tokens as a report counts them: reasoning at the output rate, as OpenCode prices it (`core/src/session/usage.ts:31`). */
const counts = (t: TokenUsageInfo): TokenCounts => ({ input: t.input, output: t.output + t.reasoning, cacheRead: t.cache.read, cacheWrite: t.cache.write });
/** A model's effort word: its variant, but none for `default`, as OpenCode shows it (`tui/src/model-preference.ts:43-45`). */
export const effortOf = (model: ModelRef | null | undefined): string | null => (model?.variant && model.variant !== 'default' ? clip(model.variant, LIMITS.short) : null);
/** A map holding its newest `max` entries. */
function keep<V>(map: Map<string, V>, key: string, value: V, max = KEPT): V {
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as string);
  return value;
}
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 200);

/**
 * A failed execution as an agent's failure, by its structured error's `type` (`core/src/session/to-session-error.ts`): a content
 * filter is a refusal, any other provider error a model API error, a permission's a block, `aborted` an abort, a tool's a tool error.
 */
function failureOf(error: SessionStructuredError, at: number): Failure {
  const t = error.type;
  const cls: FailureClass =
    t === 'provider.content-filter' ? 'Refusal' : t.startsWith('provider.') ? 'Model API error' : t === 'permission.rejected' ? 'Blocked by permission' : t === 'aborted' ? 'Aborted' : t.startsWith('tool.') ? 'Tool error' : 'Unknown';
  return { class: cls, at, tool: null, call: null, exitCode: null, outputTail: [], evidence: [clip(`opencode error: ${t}`, LIMITS.line)], retriedAs: null };
}

/** A tool result's text (`ToolTextContent` parts). */
const textOf = (content: readonly { type: string; text?: string }[] | undefined): string => (content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n');

function keptOf(m: SessionMessageInfo): Kept {
  const open = m.type === 'assistant' && m.content.some((p) => p.type === 'tool' && (p.state.status === 'streaming' || p.state.status === 'running'));
  const unsettled = m.type === 'assistant' ? !m.time.completed || open : (m.type === 'shell' || m.type === 'compaction') && m.status === 'running';
  const own =
    m.type === 'idle' ? { outcome: m.outcome } : m.type === 'user' && capture === 'full' ? { prompt: rawText(m.text) } : m.type === 'assistant' && m.error?.message === STEP_INTERRUPTED ? { stopped: m.time.completed } : {};
  return { id: m.id, type: m.type, created: m.time.created, unsettled, open, ...own };
}

/**
 * A call's end from OpenCode's structured fields, its stored part's state or the live event that wrote it: `ok`, but `failed` for a
 * shell call whose exit code is not 0 (`core/src/shell/result.ts:66-72`); `denied` for a Deny with a reason or by a rule
 * (`permission.rejected`, `core/src/session/to-session-error.ts:84-85`) and for a decline (DECLINED); `interrupted` for any other
 * abort: the calls a stopped step left (`step.ts:66,279`), a dismissed question or a location shutdown (`step.ts:265-268`), a
 * service restart (`core/src/session/runner/llm.ts:442`), and for a call the owner stopped, by its `metadata.interrupted` flag
 * (Esc on a shell call, `core/src/tool/plugin/shell.ts:387-404`, as the terminal reads it, `tui/src/routes/session/index.tsx:3020-3027`);
 * `failed` for any other error. `error` is the text a failure is keyed by (errorKey); no other text decides an outcome.
 */
function ended(tool: string, end: { error?: SessionStructuredError; content?: readonly { type: string; text?: string }[]; metadata?: Record<string, unknown> }): { outcome: 'ok' | 'failed' | 'denied' | 'interrupted'; exit: number | null; error: string | null } {
  if (end.error) {
    const { type, message } = end.error;
    const outcome = type === 'permission.rejected' || (type === 'aborted' && message === DECLINED) ? 'denied' : type === 'aborted' || end.metadata?.interrupted === true ? 'interrupted' : 'failed';
    return { outcome, exit: null, error: outcome === 'failed' ? message : null };
  }
  const exit = tool === 'shell' && typeof end.metadata?.exit === 'number' ? end.metadata.exit : null;
  return exit !== null && exit !== 0 ? { outcome: 'failed', exit, error: textOf(end.content) } : { outcome: 'ok', exit, error: null };
}

/**
 * A call that ended, its row from its stored part (`schema/src/session-message.ts:136-184`; `core/src/session/message-updater.ts`
 * tool.input.started/called/success/failed write `time.created`, `ran`, `completed`), keyed by its call id: so one that ended in a
 * stream gap or that a service restart killed has its row, and a read again changes nothing. Its fingerprint once it ran (`time.ran`)
 * and, at full capture only, that input and its result, or its error's message (a Deny's reason included).
 */
function toolRow(p: SessionMessageAssistantTool, state: SessionMessageToolStateCompleted | SessionMessageToolStateError): QueuedRow {
  const { outcome, exit, error } = ended(p.name, state);
  const input = p.time.ran === undefined ? undefined : JSON.stringify(state.input);
  const key = error === null ? null : errorKey(p.name, error, p.name === 'shell');
  // A command moved to the background has no exit code; one OpenCode stopped (`core/src/shell/result.ts` metadata) may end with 0.
  const { timeout, killed } = state.metadata ?? {};
  const command = p.name === 'shell' && input !== undefined && outcome !== 'denied' ? state.input.command : null;
  const checks = typeof command === 'string' ? checksOf(command, timeout || killed ? null : exitPassed(exit)) : [];
  return {
    id: p.id, kind: 'tool', agentId: null, t0: p.time.created, t1: p.time.completed ?? null, tool: clip(p.name, 120), outcome, exit, callHash: input === undefined ? null : callHash(p.name, input),
    errorHash: key === null ? null : createHash('sha256').update(key).digest('hex'),
    ...(checks.length > 0 ? { checks } : {}),
    ...rawOf(capture, { input, output: textOf(state.content) || (state.status === 'error' ? state.error.message : undefined) }),
  };
}

/**
 * A model request as OpenCode recorded it, its assistant message once its step ended (`core/src/session/message-updater.ts`
 * step.started/ended/failed): `t0` the step's start, `t1` its end, `stop` its finish or a failed step's error type, and at full
 * capture the texts and visible thinking it wrote.
 */
function requestRow(m: SessionMessageAssistant, t1: number): QueuedRow {
  const said = (type: 'text' | 'reasoning') => (capture === 'full' ? m.content.reduce<string | undefined>((was, p) => (p.type === type && p.text ? joinRaw(was, p.text) : was), undefined) : undefined);
  const stop = m.error?.type ?? m.finish;
  const tokens = m.tokens ? counts(m.tokens) : null;
  return { id: m.id, kind: 'request', agentId: null, t0: m.time.created, t1, model: clip(m.model.id, 120), effort: effortOf(m.model), tokens, stop: stop === undefined ? null : clip(stop, 120), ...rawOf(capture, { message: said('text'), thinking: said('reasoning') }) };
}

export class Fleet {
  readonly sessions = new Map<string, Session>();
  readonly boards = new Map<string, Board>();
  readonly perms = new Map<string, Perm>();
  readonly forms = new Map<string, Form>();
  readonly settled = new Map<string, Settled>();
  /** The service now; null while none is connected. */
  link: Link | null = null;
  /** Bumped on every connect and disconnect: a read begun on an older connection applies nothing. */
  private gen = 0;
  /** The service process last connected to: another means a new instance, which unloaded every project. */
  private pid: number | null = null;
  /** Sessions in the last `session/active` reply; live events of sessions not placed yet. */
  private active = new Set<string>();
  private unplaced = new Map<string, Ev[]>();
  /** Execution events seen while `session/active` is read, which win over its reply; requests settled while lists are read. */
  private touched: Set<string> | null = null;
  private gone: Set<string> | null = null;
  /** Each project folder's models (`GET /api/model`), once per connection: context windows by provider and model. */
  private models = new Map<string, Map<string, number> | null>();
  private work: Promise<void> = Promise.resolve();
  /** A pass's reads are queued and not done yet (pass). */
  private syncing = false;
  private lastError = '';

  constructor(
    private readonly activityFeed: boolean,
    private readonly log: (line: string) => void,
  ) {}

  // ---- the connection ----------------------------------------------------------------------------------------------

  /** A `server.connected`: what was missed is read again, and a new instance ends every board with nothing running. */
  connected(link: Link): void {
    const gen = ++this.gen;
    this.link = link;
    this.models.clear();
    const touched = (this.touched = new Set());
    this.gone = new Set();
    this.queue(async () => {
      const active = await link.client.session.active({ signal: link.signal }).catch((err: unknown) => void this.failed('reading the active sessions', err));
      if (gen !== this.gen) return;
      this.touched = null;
      if (active) {
        this.active = new Set(Object.keys(active));
        for (const s of this.sessions.values()) if (!touched.has(s.id)) s.running = this.active.has(s.id);
      }
      if (this.pid !== null && this.pid !== link.pid) for (const b of this.boards.values()) if (!this.running(b)) this.end(b, 'inactive', Date.now());
      this.pid = link.pid;
      // The sessions placed now are read by placing them; the ones followed already are read again.
      const followed = [...this.sessions.values()];
      for (const id of this.active) await this.place(id, gen);
      for (const s of followed) await this.read(s, gen);
      // A request lists only where its project is loaded (`server/src/handlers/permission.ts:60-67`): active sessions and theirs.
      const inActive = (s: Session | undefined): boolean => !!s && (this.active.has(s.id) || inActive(s.parentId === null ? undefined : this.sessions.get(s.parentId)));
      for (const s of [...this.sessions.values()]) if (inActive(s)) await this.readRequests(s, gen);
      if (gen === this.gen) this.gone = null;
    });
  }

  /**
   * The stream ended: nothing of it holds. What is pending is listed again at the next connect, what was missed read again, and
   * each session's events wait until then, as at first sight.
   */
  disconnected(): void {
    this.gen++;
    this.link = null;
    this.touched = this.gone = null;
    this.perms.clear();
    this.forms.clear();
    this.unplaced.clear();
    for (const s of this.sessions.values()) s.placed = false;
  }

  /** Each pass (main.ts): the sessions changed since their last read began are read again, in one job after the reads queued. */
  pass(): void {
    if (!this.link || this.syncing || ![...this.sessions.values()].some((s) => s.due)) return;
    this.syncing = true;
    const gen = this.gen;
    this.queue(async () => {
      try {
        for (const s of [...this.sessions.values()]) if (s.due) await this.read(s, gen);
      } finally {
        this.syncing = false;
      }
    });
  }

  private queue(job: () => Promise<void>): void {
    this.work = this.work.then(job).catch((err: unknown) => this.failed('reading OpenCode', err));
  }

  /** A read that failed: logged once per distinct line, as hermes-reporter logs a failed read. */
  private failed(what: string, err: unknown): void {
    const line = `opencode-reporter: ${what}: ${message(err)}`;
    if (line !== this.lastError) this.log(line);
    this.lastError = line;
  }

  /**
   * One event from the stream: applied to its session once that is placed (read since the connection began), so a call it ends, or a
   * permission it asks for, finds the call the read noted; until then it waits, and an unknown session is placed.
   */
  event(e: Event): void {
    if (e.type === 'server.connected') return;
    if (e.type === 'location.shutdown') return this.shutdown(e);
    const id = e.type === 'form.created' ? e.data.form.sessionID : e.data.sessionID;
    const s = this.sessions.get(id);
    if (s?.placed) return this.apply(s, e);
    // A form's owner "global" is MCP's sentinel, no session (`schema/src/form.ts:136-140`); a deleted session cannot be followed.
    if (id === 'global' || (!s && e.type === 'session.deleted')) return;
    const waiting = this.unplaced.get(id);
    if (waiting) waiting.push(e);
    else {
      this.unplaced.set(id, [e]);
      const gen = this.gen;
      if (!s) this.queue(() => this.place(id, gen));
    }
  }

  /**
   * Places a session not followed yet: up its `parentID` chain to a followed session or a root, and for a new root its
   * descendants, each then read; its events are applied after its first read.
   */
  private async place(id: string, gen: number): Promise<void> {
    const link = this.link;
    const fresh: Session[] = [];
    try {
      if (!link || gen !== this.gen) return;
      const chain: SessionInfo[] = [];
      for (let at: string | undefined = id; at !== undefined && !this.sessions.has(at) && chain.length < DEPTH; at = chain.at(-1)!.parentID) {
        chain.push(await link.client.session.get({ sessionID: at }, { signal: link.signal }));
      }
      if (gen !== this.gen) return;
      for (const info of chain.reverse()) fresh.push(this.add(info));
      if (fresh[0]?.parentId === null) {
        for (let i = 0; i < fresh.length; i++) {
          const { data } = await link.client.session.list({ parentID: fresh[i]!.id, limit: LIMITS.agents }, { signal: link.signal });
          if (gen !== this.gen) return;
          for (const info of data) if (!this.sessions.has(info.id)) fresh.push(this.add(info));
        }
      }
    } catch (err) {
      if (gen === this.gen) this.failed(`following session ${id}`, err);
    } finally {
      for (const s of fresh) await this.read(s, gen);
      // Events of a session no read placed (it is gone, or the read failed) go with it.
      if (!this.sessions.has(id)) this.unplaced.delete(id);
    }
  }

  private add(info: SessionInfo): Session {
    const parent = info.parentID === undefined ? undefined : this.sessions.get(info.parentID);
    const s: Session = {
      id: info.id, parentId: parent ? parent.id : null, rootId: parent ? parent.rootId : info.id, placed: false, due: true, reading: false,
      complete: false, forked: info.fork ? info.time.created : 0, msgs: [], busy: info.time.busy ?? null, idle: info.time.idle ?? null, title: info.title ?? null, agent: info.agent ?? null, model: info.model ?? null, createdAt: info.time.created,
      directory: info.location.directory, subpath: info.subpath ?? null, running: this.active.has(info.id), outcome: info.outcome ?? null,
      endedAt: null, failure: null, usage: new Map(), total: info.tokens, last: null, toolCalls: 0, toolCounts: new Map(),
      lastTool: null, failures: 0, requests: 0, calls: new Map(), toolOpen: false, blowouts: 0, answer: null, lastActivityAt: null, activity: [],
    };
    this.sessions.set(s.id, s);
    if (parent) this.boards.get(s.rootId)?.members.add(s.id);
    else {
      this.boards.set(s.id, {
        root: s, members: new Set(), events: [], rows: [], sent: new Map(), watched: [], plan: null, firstPrompt: null, prompts: new Map(),
        endReason: null, endedAt: 0, shutdownAt: 0, placeCwd: null, projectRoot: null, repoName: null, git: null, files: null, gitBase: null,
      });
    }
    return s;
  }

  /**
   * Reads what OpenCode persisted of a session: its info (`GET /api/session/:id`: its total, `time.busy`), then its messages
   * (messages). The messages read set its usage, model, context and request rows (recorded), and the root's turns are derived from
   * all it keeps (turns): a fork's copies are left out of both, as OpenCode's own figures leave them (`core/src/session/stats.ts`).
   * Its usage is whole once read through. A read the connection ended is read again at the next connect; one that failed otherwise
   * is logged and read again after the session's next event. Its first read on a connection places it: the events kept meanwhile
   * are applied, in order.
   */
  private async read(s: Session, gen: number): Promise<void> {
    const link = this.link;
    if (!link || gen !== this.gen || this.sessions.get(s.id) !== s) return;
    s.due = false;
    s.reading = true;
    try {
      // The info first: a turn that ended after it shows in the messages, so the open turn is never one the messages closed (turns).
      const info = await link.client.session.get({ sessionID: s.id }, { signal: link.signal });
      const got = await this.messages(s, link, gen);
      const b = this.boards.get(s.rootId);
      if (!got || !b) return;
      s.total = info.tokens;
      s.busy = info.time.busy ?? null;
      s.idle = info.time.idle ?? null;
      s.msgs = got.msgs;
      s.toolOpen = s.msgs.some((k) => k.open);
      for (const m of got.read) if (m.time.created >= s.forked) this.recorded(b, s, m);
      s.complete = true;
      if (s.parentId === null) this.turns(b, s);
    } catch (err) {
      if (gen === this.gen) this.failed(`reading session ${s.id}`, err);
    } finally {
      s.reading = false;
      if (!s.placed && gen === this.gen && this.sessions.get(s.id) === s) {
        s.placed = true;
        for (const e of this.unplaced.get(s.id) ?? []) this.apply(s, e);
        this.unplaced.delete(s.id);
      }
    }
  }

  /**
   * A session's messages as OpenCode's own client syncs them (`client/src/solid/data.ts:2050-2110`): `msgs` all it keeps, oldest
   * first, and `read` the messages read now. After the first read: the newest page, and older pages while they do not meet the kept
   * messages, under the client's cap (`:96-97`); what follows the first one read is replaced, as a revert removes from its boundary
   * to the end, and each kept message before it still changing (`unsettled`, `:211-218`) is read again by its id, one gone keeping
   * what was read of it. Pages that never meet the kept ones (a longer absence, or an anchor a revert deleted) and a first read take
   * the whole history, as the client's loadMore `all`, since usage needs every message. Null when the connection ended.
   */
  private async messages(s: Session, link: Link, gen: number): Promise<{ msgs: Kept[]; read: SessionMessageInfo[] } | null> {
    const ended = () => gen !== this.gen || this.sessions.get(s.id) !== s;
    const list = (q: { cursor: string; limit: number } | { order: 'asc' | 'desc'; limit: number }) => link.client.message.list({ sessionID: s.id, ...q }, { signal: link.signal });
    if (s.complete) {
      let page = await list({ order: 'desc', limit: NEWEST });
      const pages = [page.data];
      const read = () => pages.flat().reverse();
      const apart = (first = read()[0], oldest = s.msgs[0]) => !!first && !!oldest && !s.msgs.some((k) => k.id === first.id) && !read().some((m) => m.id === oldest.id);
      for (const limit of BRIDGE) {
        if (ended()) return null;
        if (!page.cursor.next || !apart()) break;
        page = await list({ cursor: page.cursor.next, limit });
        pages.push(page.data);
      }
      if (ended()) return null;
      if (!apart()) {
        const at = s.msgs.findIndex((k) => k.id === read()[0]?.id);
        const kept = at < 0 ? [] : s.msgs.slice(0, at);
        const again: SessionMessageInfo[] = [];
        for (const k of kept.filter((x) => x.unsettled)) {
          const m = await link.client.session.message.get({ sessionID: s.id, messageID: k.id }, { signal: link.signal }).catch((err: unknown) => (isMessageNotFoundError(err) ? undefined : Promise.reject(err)));
          if (ended()) return null;
          if (m) again.push(m);
        }
        const fresh = new Map(again.map((m) => [m.id, keptOf(m)]));
        return { msgs: [...kept.map((k) => fresh.get(k.id) ?? k), ...read().map(keptOf)], read: [...again, ...read()] };
      }
    }
    const pages: SessionMessageInfo[][] = [];
    for (let page = await list({ order: 'asc', limit: PAGE }); ; page = await list({ cursor: page.cursor.next!, limit: PAGE })) {
      if (ended()) return null;
      pages.push(page.data);
      if (page.data.length < PAGE || !page.cursor.next) return { msgs: pages.flat().map(keptOf), read: pages.flat() };
    }
  }

  /**
   * A message read. A step's (its assistant message) and a completed compaction's usage under its model, by message id. A step's
   * model is the newest, and one that ended with tokens the last for the context; one that ended is a request row, and each call in
   * it that ended a tool row (derived). While the session runs, its calls still open are noted, so a permission request shows its
   * call (asks.ts) and the live counts and feed find it (called, toolEnded).
   */
  private recorded(b: Board, s: Session, m: SessionMessageInfo): void {
    if (m.type === 'compaction') {
      if (m.status === 'completed' && m.model && m.tokens) this.setUsage(s, m.id, m.model.id, m.tokens);
      return;
    }
    if (m.type !== 'assistant') return;
    s.model = m.model;
    if (m.tokens) {
      this.setUsage(s, m.id, m.model.id, m.tokens);
      if (!m.error) this.context(s, m.tokens, m.model, s.running);
    }
    if (m.time.completed) this.derived(b, s, requestRow(m, m.time.completed));
    for (const p of m.content) {
      if (p.type !== 'tool') continue;
      // An ended call's row is built only where derived() would queue it, by its rule on `t1 ?? t0`: none at capture off or past the window.
      if (p.state.status === 'completed' || p.state.status === 'error') {
        if (capture !== 'off' && Date.now() - (p.time.completed ?? p.time.created) <= LIVE_WINDOW_MS) this.derived(b, s, toolRow(p, p.state));
      } else if (s.running && !s.calls.has(p.id)) keep(s.calls, p.id, { tool: p.name, input: p.state.status === 'running' ? p.state.input : null });
    }
  }

  /**
   * The root's turns as OpenCode records them: a turn is the span between `idle` markers, which a shutdown does not record
   * (`schema/src/session-message.ts:298-301`), named by the marker before it, or by the session for its first. One that ended
   * takes its end and outcome from its marker. The one running is the span after the last marker while the session works by the
   * app's `workingSince` (`time.busy` not older than `time.idle`, `app/src/shell/titlebar/inbox-working.ts`) and the info is newer
   * than that marker, by `time.busy` or by `time.idle` (so not a turn that ended after the info was read; a successor can start in
   * the millisecond its predecessor ended); it runs whatever came before its first step. The span after the last marker has ended
   * instead while the session does not run (`running`: `session/active` at each connect, then its execution events) and its last
   * step is one OpenCode stopped: a decline or a dismissed question ends the execution as a shutdown, which writes no marker
   * (`core/src/session/execution.ts:164`, `message-updater.ts:153`); it ends at that step's end, interrupted, as the terminal shows
   * it (`tui/src/routes/session/index.tsx:2041,2075`), and a later prompt continues it. A turn starts at its first input, as the
   * terminal measures it (`util/src/session-turn.ts:28-34,69-81`), so a turn a revert reuses starts at its own prompt; a manual
   * compaction opens one too, since it writes no user message (`core/src/session/runner/llm.ts:108-111`). Before any input it
   * starts at `time.busy`. At full capture its prompt is the user messages delivered in it.
   */
  private turns(b: Board, s: Session): void {
    let id = s.id;
    let since = -Infinity;
    let first = Infinity;
    let prompt: string | undefined;
    let stopped: number | undefined;
    const row = (t1: number | null, end: TurnEnd | null) => this.derived(b, s, { id, kind: 'turn', agentId: null, t0: first < Infinity ? first : (t1 ?? s.busy!), t1, end, ...rawOf(capture, { prompt }) });
    for (const m of s.msgs) {
      if (m.created < s.forked) continue;
      if (m.type === 'idle') {
        row(m.created, TURN_END[m.outcome!]);
        [id, since, first, prompt, stopped] = [m.id, m.created, Infinity, undefined, undefined];
      } else if (m.type === 'user' || m.type === 'synthetic' || m.type === 'compaction') {
        first = Math.min(first, m.created);
        if (m.prompt !== undefined) prompt = joinRaw(prompt, m.prompt);
      } else if (m.type === 'assistant') stopped = m.stopped;
    }
    const working = s.busy !== null && !(s.idle !== null && s.idle > s.busy) && (s.busy > since || (s.idle !== null && s.idle >= since));
    if (!s.running && stopped !== undefined) row(stopped, TURN_END.interrupted);
    else if (working) row(null, null);
  }

  /**
   * A row derived from what OpenCode persisted, queued when it says something this process has not queued under its id, so sending
   * it again changes nothing (the server keeps a row's facts, `server/src/fleet/db.ts` putRow).
   */
  private derived(b: Board, s: Session, row: QueuedRow): void {
    if (capture === 'off' || Date.now() - (row.t1 ?? row.t0) > LIVE_WINDOW_MS) return;
    const sig = createHash('sha256').update(JSON.stringify(row)).digest('base64');
    if (b.sent.get(row.id) === sig) return;
    keep(b.sent, row.id, sig);
    this.row(b, s, row);
  }

  /** The permissions and forms a session waits on now; one settled while they were read stays settled. */
  private async readRequests(s: Session, gen: number): Promise<void> {
    const link = this.link;
    if (!link || gen !== this.gen) return;
    try {
      const [perms, forms] = await Promise.all([
        link.client.permission.list({ sessionID: s.id }, { signal: link.signal }),
        link.client.session.form.list({ sessionID: s.id }, { signal: link.signal }),
      ]);
      if (gen !== this.gen) return;
      const at = Date.now();
      for (const r of perms) if (!this.gone?.has(r.id) && !this.perms.has(r.id)) this.perms.set(r.id, { ...r, at });
      for (const f of forms) if (!this.gone?.has(f.id) && !this.forms.has(f.id)) this.forms.set(f.id, { ...f, at });
    } catch (err) {
      if (gen === this.gen) this.failed(`reading session ${s.id}'s requests`, err);
    }
  }

  // ---- events -------------------------------------------------------------------------------------------------------

  private apply(s: Session, e: Ev): void {
    const b = this.boards.get(s.rootId);
    if (!b) return;
    const at = e.created;
    const root = s.parentId === null;
    if ('durable' in e && e.durable) {
      s.lastActivityAt = Math.max(s.lastActivityAt ?? 0, at);
      // A board that left as inactive and records anything later is followed live again.
      if (b.endReason === 'inactive' && at > b.endedAt) b.endReason = null;
    }
    // What OpenCode persisted of the session may have changed: the next pass reads it. A request changes no message; a deleted
    // session has nothing left to read.
    if (e.type.startsWith('session.') && e.type !== 'session.deleted') s.due = true;
    switch (e.type) {
      case 'session.created': {
        const d = e.data;
        if (root) this.emit(b, s, 'start', `session.start${d.model ? ` · ${d.model.id}` : ''}`, at, e.id);
        else this.emit(b, s, 'spawn', `spawned ${d.agent ?? 'subagent'}${d.title ? `: ${d.title}` : ''}`, at, e.id, { kind: 'subagent' });
        break;
      }
      case 'session.renamed':
        s.title = e.data.title;
        break;
      case 'session.archived':
      case 'session.deleted':
        if (root) this.end(b, e.type === 'session.archived' ? 'archived' : 'deleted', at);
        break;
      case 'session.unarchived':
        if (root && b.endReason === 'archived') b.endReason = null;
        break;
      case 'session.execution.started':
        this.touched?.add(s.id);
        s.running = true;
        s.outcome = null;
        s.failure = null;
        break;
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        this.executionEnded(b, s, e);
        break;
      case 'session.step.started':
        s.model = e.data.model;
        break;
      case 'session.step.ended':
      case 'session.step.failed':
        this.stepEnded(b, s, e);
        break;
      case 'session.text.ended':
        s.answer = e.data.text;
        this.entry(b, s, { at, kind: 'text', text: activityText(e.data.text) });
        break;
      case 'session.tool.input.started':
        keep(s.calls, e.data.id, { tool: e.data.name, input: null });
        break;
      case 'session.tool.called':
        this.called(b, s, e);
        break;
      case 'session.tool.success':
      case 'session.tool.failed':
        this.toolEnded(b, s, e);
        break;
      case 'session.compaction.started': {
        const where = root ? 'on the orchestrator' : `in “${s.title || s.agent || 'an agent'}”`;
        if (e.data.reason === 'auto') {
          s.blowouts++;
          this.emit(b, s, 'blow', `context window exceeded (blowout #${s.blowouts}) ${where}`, at, e.id, { kind: 'auto-compact', tokensBefore: null, tokensAfter: null });
        } else this.emit(b, s, 'compact', `manual compaction ${where}`, at, e.id, { trigger: 'manual' });
        break;
      }
      case 'session.inbox.enqueued':
        if (e.data.item.type === 'user' && root) b.firstPrompt ??= e.data.item.payload.text;
        break;
      case 'permission.asked':
        this.perms.set(e.data.id, { ...e.data, at });
        s.lastActivityAt = Math.max(s.lastActivityAt ?? 0, at);
        break;
      case 'permission.replied': {
        const reject = e.data.reply === 'reject';
        this.settle(e.data.requestID, { at, answer: reject ? 'denied' : 'allowed', reject, seen: false });
        break;
      }
      case 'form.created':
        this.forms.set(e.data.form.id, { ...e.data.form, at });
        s.lastActivityAt = Math.max(s.lastActivityAt ?? 0, at);
        break;
      case 'form.replied': {
        const answer = Object.values(e.data.answer).map((v) => (Array.isArray(v) ? v.join(', ') : String(v))).join('; ');
        this.settle(e.data.id, { at, answer, reject: false, seen: false });
        break;
      }
      case 'form.cancelled':
        this.settle(e.data.id, { at, answer: null, reject: false, seen: false });
        break;
    }
  }

  private settle(id: string, how: Settled): void {
    this.perms.delete(id);
    this.forms.delete(id);
    this.gone?.add(id);
    keep(this.settled, id, how);
  }

  /**
   * OpenCode unloaded a project (60 minutes with no session event there by default, never while a session there runs or a client
   * holds it, `core/src/location-activity.ts`, `core/src/location-lifecycle.ts:59-72`): each board in that folder with nothing
   * running leaves, `inactive`.
   */
  private shutdown(e: Of<'location.shutdown'>): void {
    const dir = e.location?.directory;
    for (const b of this.boards.values()) {
      if (b.root.directory !== dir) continue;
      b.shutdownAt = e.created;
      if (!this.running(b)) this.end(b, 'inactive', e.created);
    }
  }

  private end(b: Board, reason: string, at: number): void {
    if (b.endReason !== null && reason === 'inactive') return;
    b.endReason = reason;
    b.endedAt = at;
  }

  private executionEnded(b: Board, s: Session, e: Of<'session.execution.succeeded' | 'session.execution.failed' | 'session.execution.interrupted'>): void {
    const at = e.created;
    this.touched?.add(s.id);
    s.running = false;
    s.endedAt = at;
    s.outcome = e.type === 'session.execution.succeeded' ? 'succeeded' : e.type === 'session.execution.failed' ? 'failed' : 'interrupted';
    const error = e.type === 'session.execution.failed' ? e.data.error : null;
    s.failure = error ? failureOf(error, at) : null;
    if (s.parentId === null) {
      if (error) this.emit(b, s, 'fail', `orchestrator turn ended with an error (${error.type})`, at, e.id, { category: clip(error.type, 120) });
      return;
    }
    const desc = s.title || s.agent || 'agent';
    if (s.failure) this.emit(b, s, 'fail', `failed: ${desc} (${s.failure.class})`, at, e.id, { class: s.failure.class });
    else if (s.outcome === 'interrupted') this.emit(b, s, 'note', `aborted: ${desc}`, at, e.id);
    else this.emit(b, s, 'done', `finished: ${desc}`, at, e.id);
  }

  /** A model request ended: counted, its context, the files it changed. Its usage and its row come from its message (recorded). */
  private stepEnded(b: Board, s: Session, e: Of<'session.step.ended' | 'session.step.failed'>): void {
    s.requests++;
    if (e.type !== 'session.step.ended') return;
    if (s.model) this.context(s, e.data.tokens, s.model, true);
    // Paths relative to the project root (`core/src/snapshot.ts:35`).
    (e.data.files ?? []).forEach((file, i) => {
      const abs = path.resolve(b.projectRoot ?? s.directory, file);
      if (abs.length <= LIMITS.path) this.emit(b, s, 'edit', `editing ${path.basename(abs)}`, e.created, `${e.id}.${i}`, { path: abs });
    });
  }

  /** A message's usage, its step's or its compaction's, whole: set by each read of the message, never added twice. */
  private setUsage(s: Session, message: string, model: string, t: TokenUsageInfo): void {
    const tier: ModelUsage['tier'] = t.input + t.cache.read + t.cache.write > longLine(model) ? 'long' : 'std';
    s.usage.set(message, { model, tier, tokens: { ...counts(t), cacheWrite1h: 0 } });
  }

  /**
   * A step that ended with tokens: the last for its session's context fill (contextOf), and its folder's models wanted while the
   * session's project is loaded (`GET /api/model` would load it): after a live step, or a step read while the session runs.
   */
  private context(s: Session, t: TokenUsageInfo, model: ModelRef, loaded: boolean): void {
    const tokens = t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
    if (tokens <= 0) return;
    s.last = { tokens, model };
    if (loaded) this.wantModels(s.directory);
  }

  /** A call with its input: counted, its feed entry (a shell call with its whole command), a todo list the plan. */
  private called(b: Board, s: Session, e: Of<'session.tool.called'>): void {
    const call = s.calls.get(e.data.id);
    if (!call) return;
    const input = e.data.input;
    call.input = input;
    s.toolCalls++;
    s.toolCounts.set(call.tool, (s.toolCounts.get(call.tool) ?? 0) + 1);
    s.lastTool = call.tool;
    const entry: ActivityEntry = { at: e.created, kind: 'tool', text: summarizeCall(call.tool, input), id: e.data.id };
    // The Claude reporter's Bash entry (mod/claude-reporter/hooks/activityDetail.ts toolEntry): redacted, cut with its marker.
    if (call.tool === 'shell' && typeof input.command === 'string') {
      entry.command = keptText(rawText(input.command));
      if (input.command.length > COMMAND_MAX) entry.commandCut = true;
    }
    this.entry(b, s, entry);
    if (call.tool === 'todowrite' && s.parentId === null) this.plan(b, input.todos, e.created, e.id);
  }

  /**
   * A call ended, live: by its outcome (ended), the failures in a row the card counts and its feed entry's end; a subagent call, the
   * task of the session it started. Its row comes from its stored part at the read the event leads to (toolRow).
   */
  private toolEnded(b: Board, s: Session, e: Of<'session.tool.success' | 'session.tool.failed'>): void {
    const d = e.data;
    const call = s.calls.get(d.id);
    if (!call) return;
    const { outcome, exit } = ended(call.tool, d);
    if (outcome === 'failed') s.failures++;
    else if (outcome === 'ok') s.failures = 0;
    const child = e.type === 'session.tool.success' ? e.data.metadata?.sessionID : undefined;
    if (call.tool === 'subagent' && typeof child === 'string' && typeof call.input?.prompt === 'string' && !b.prompts.has(child)) b.prompts.set(child, call.input.prompt);
    const entry = s.activity.find((x) => x.id === d.id);
    if (entry) {
      entry.done = true;
      if (outcome === 'failed' || outcome === 'denied') entry.failed = true;
      if (exit !== null) entry.exitCode = exit;
    }
  }

  /** The latest todo list is the plan, with codex-reporter's plan events (mapping.ts plan). */
  private plan(b: Board, todos: unknown, at: number, key: string): void {
    if (!Array.isArray(todos)) return;
    const next: PlanStep[] = (todos as { content?: unknown; status?: unknown }[])
      .flatMap((t) => (typeof t?.content === 'string' && typeof t.status === 'string' && TODO_STATES[t.status] ? [{ text: t.content, state: TODO_STATES[t.status]! }] : []))
      .slice(0, LIMITS.planSteps)
      .map((t, i) => ({ id: `todo-${i + 1}`, text: clip(t.text.replace(/\s+/g, ' ').trim(), LIMITS.text), state: t.state, activeText: null, ownerAgentId: null, ownerLabel: null }));
    const was = b.plan ?? [];
    b.plan = next;
    const s = b.root;
    if (!was.length && next.length) this.emit(b, s, 'plan', 'plan started (TodoWrite)', at, `${key}.s`);
    next.forEach((st, i) => {
      if (st.state === 'active' && was[i]?.state !== 'active') this.emit(b, s, 'plan', `step started: ${st.text}`, at, `${key}.${i}`);
    });
    if (next.length && next.every((st) => st.state === 'done') && !was.every((st) => st.state === 'done')) this.emit(b, s, 'plan', `plan complete: ${next.length} steps`, at, `${key}.c`);
  }

  /** An event of the board; one that happened more than LIVE_WINDOW_MS before it was read is history and is not queued. */
  private emit(b: Board, s: Session, kind: ActivityEvent['kind'], text: string, at: number, id: string, data: Record<string, unknown> | null = null): void {
    if (Date.now() - at > LIVE_WINDOW_MS) return;
    b.events.push({ id: clip(id, LIMITS.id), t: at, kind, agentId: s.parentId === null ? null : s.id, text: clip(text.replace(/\s+/g, ' ').trim(), LIMITS.text), data });
    if (b.events.length > EVENTS_KEPT) b.events.splice(0, b.events.length - EVENTS_KEPT);
  }

  /** A row of the record, a descendant's under its id (it sends no turn row); none at capture `off`, none that is history. */
  private row(b: Board, s: Session, row: QueuedRow): void {
    if (capture === 'off' || (row.kind === 'turn' && s.parentId !== null) || Date.now() - (row.t1 ?? row.t0) > LIVE_WINDOW_MS) return;
    b.rows.push({ ...row, agentId: s.parentId === null ? null : s.id });
  }

  // ---- the feed -----------------------------------------------------------------------------------------------------

  private entry(b: Board, s: Session, e: ActivityEntry): void {
    if (!this.activityFeed || !b.watched.includes(s.parentId === null ? '@orchestrator' : s.id)) return;
    s.activity.push({ ...e, text: clip(e.text, LIMITS.activityText) });
    if (s.activity.length > ACTIVITY_KEPT) s.activity.splice(0, s.activity.length - ACTIVITY_KEPT);
  }

  /** The reply's watch list: the entries of a loop no longer watched are forgotten. */
  setWatched(b: Board, watched: string[]): void {
    b.watched = this.activityFeed ? watched : [];
    for (const s of this.familyOf(b)) if (!b.watched.includes(s.parentId === null ? '@orchestrator' : s.id)) s.activity = [];
  }

  // ---- what reports read --------------------------------------------------------------------------------------------

  familyOf(b: Board): Session[] {
    return [b.root, ...[...b.members].flatMap((id) => this.sessions.get(id) ?? [])];
  }

  private running(b: Board): boolean {
    return this.familyOf(b).some((s) => s.running);
  }

  /** A family member is being read, or changed since its last read: its figures are not whole yet. */
  reading(b: Board): boolean {
    return this.familyOf(b).some((s) => s.due || s.reading);
  }

  /** Every member's messages read through: until then the report carries no usage (unknown), as codex-reporter's does. */
  usageReady(b: Board): boolean {
    return this.familyOf(b).every((s) => s.complete);
  }

  /**
   * OpenCode's own order (`app/src/shell/titlebar/inbox-model.ts:177-187`): a pending permission anywhere in the family, then a
   * pending form, then anything executing, then idle. The note names the request the dashboard's panel shows, by the panel's own
   * rule (`protocol.ts` openAsk: the newest, the root's before an agent's), each request taken as the ask asks.ts announces for it:
   * a permission's `<action>(<the call's command, else its first resource>)`, a question's first field title, another form's title.
   */
  statusOf(b: Board): { status: 'running' | 'waiting' | 'done'; waitReason: 'permission' | 'input' | 'idle' | null; waitNote: string | null } {
    if (b.endReason !== null) return { status: 'done', waitReason: null, waitNote: null };
    const family = new Set([b.root.id, ...b.members]);
    const shown = <T extends Perm | Form>(pending: Iterable<T>): T | undefined =>
      openAsk({ asks: [...pending].flatMap((x) => (family.has(x.sessionID) ? [{ x, agentId: x.sessionID === b.root.id ? null : x.sessionID, openedAt: x.at, state: 'open' as const }] : [])) })?.x;
    const r = shown(this.perms.values());
    if (r) {
      const command = r.source ? this.sessions.get(r.sessionID)?.calls.get(r.source.id)?.input?.command : undefined;
      const arg = typeof command === 'string' ? command : (r.resources[0] ?? '');
      return { status: 'waiting', waitReason: 'permission', waitNote: `${clip(r.action, 40)}(${clipFree(arg, 117)})` };
    }
    const f = shown(this.forms.values());
    if (f) {
      const title = f.metadata?.kind === 'question' ? (f.fields[0]?.title ?? f.title) : f.title;
      return { status: 'waiting', waitReason: 'input', waitNote: clipFree(title, LIMITS.waitNote) };
    }
    if (this.running(b)) return { status: 'running', waitReason: null, waitNote: null };
    return { status: 'waiting', waitReason: 'idle', waitNote: null };
  }

  /**
   * Tokens per model and tier of `sessions`: their messages' own (steps and compactions), and under `unknown` what OpenCode's own total holds
   * beyond them, per kind and never below zero (title and generate calls, failed compactions; hermes-reporter's residual rule,
   * `hermes-reporter/src/store.ts:172-195`). The model is OpenCode's `model.id` as recorded, never prefixed: the server prices
   * a model under its own id only (server/src/fleet/pricing.ts).
   */
  usageOf(sessions: readonly Session[]): ModelUsage[] {
    const merged = new Map<string, ModelUsage>();
    const add = (u: ModelUsage) => {
      const key = `${u.model}\u0000${u.tier}`;
      const was = merged.get(key)?.tokens ?? zero();
      merged.set(key, { model: u.model, tier: u.tier, tokens: { input: was.input + u.tokens.input, output: was.output + u.tokens.output, cacheRead: was.cacheRead + u.tokens.cacheRead, cacheWrite: was.cacheWrite + u.tokens.cacheWrite, cacheWrite1h: 0 } });
    };
    for (const s of sessions) {
      const counted = zero();
      for (const u of s.usage.values()) {
        add(u);
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) counted[k] += u.tokens[k];
      }
      const total = counts(s.total);
      const rest = { ...zero(), input: Math.max(0, total.input - counted.input), output: Math.max(0, total.output - counted.output), cacheRead: Math.max(0, total.cacheRead - counted.cacheRead), cacheWrite: Math.max(0, total.cacheWrite - counted.cacheWrite) };
      if (rest.input + rest.output + rest.cacheRead + rest.cacheWrite > 0) add({ model: 'unknown', tier: 'std', tokens: rest });
    }
    return [...merged.values()].slice(0, LIMITS.usageModels).map((u) => ({ ...u, model: clip(u.model, 120) }));
  }

  /**
   * The last `step.ended`'s tokens (input, output, reasoning, cache reads and writes) over its model's context window, percent
   * rounded, as OpenCode's terminal computes it (`tui/src/util/session.ts:46-60`); the window null when OpenCode lists no such model.
   */
  contextOf(s: Session): ContextFill {
    if (!s.last) return NO_CONTEXT;
    const window = this.models.get(s.directory)?.get(`${s.last.model.providerID}\u0000${s.last.model.id}`) || null;
    return { tokens: s.last.tokens, window, percent: window ? Math.round((s.last.tokens / window) * 100) : null };
  }

  /** A folder's models, read once per connection after a step there (`GET /api/model`, the session's project already loaded). */
  private wantModels(dir: string): void {
    const link = this.link;
    if (!link || this.models.has(dir)) return;
    this.models.set(dir, null);
    const gen = this.gen;
    link.client.model.list({ location: { directory: dir } }, { signal: link.signal }).then(
      ({ data }) => {
        if (gen === this.gen) this.models.set(dir, new Map(data.map((m) => [`${m.providerID}\u0000${m.id}`, m.limit.context])));
      },
      (err: unknown) => {
        if (gen === this.gen) this.failed(`reading the models of ${dir}`, err);
      },
    );
  }

  drainEvents(b: Board): ActivityEvent[] {
    return b.events.splice(0);
  }

  drainRows(b: Board): QueuedRow[] {
    return b.rows.splice(0);
  }

  /** A board whose final report was taken: forgotten whole. A later event follows it again, its messages read again. */
  forget(b: Board): void {
    const family = this.familyOf(b);
    for (const s of family) this.sessions.delete(s.id);
    const ids = new Set(family.map((s) => s.id));
    for (const [id, r] of this.perms) if (ids.has(r.sessionID)) this.perms.delete(id);
    for (const [id, f] of this.forms) if (ids.has(f.sessionID)) this.forms.delete(id);
    this.boards.delete(b.root.id);
  }
}

/** Free text cut to `max`, whitespace folded: a command or a title shown as a wait note gets the broader rules too. */
function clipFree(text: string, max: number): string {
  return clipFreeText(text.replace(/\s+/g, ' ').trim(), max);
}
