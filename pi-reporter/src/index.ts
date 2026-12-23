// pi-reporter: a Pi extension that reports the Pi session of the process it runs in, observe-only. install.ts --pi
// puts a three-line file in Pi's extensions folder that loads this module from the clone, so it runs inside every `pi` process,
// as the Claude plugin's mod runs inside Claude Code. It reads Pi's events and its session's entries, and posts with
// codex-reporter's transport, redaction, machine identity and git readers, imported, never copied (hermes-reporter's way). It
// never calls a Pi action, registers nothing, appends no entry and returns nothing from a handler. It never subscribes to
// `tool_call` (run outside Pi's try/catch, able to block the user's tool, runner.ts:1261-1279), to a boundary event
// (`turn_end`, `agent_before_settle`, after each of whose handlers Pi rebuilds its context, runner.ts:1048-1100), or to any event
// that can change Pi's input, context or request. It never imports codex-reporter's config.ts or mapping.ts: config.ts loads the
// working directory's `.env`, which inside Pi is the owner's project (config.ts:10-14).
//
// Its configuration, ~/.sitrep/pi-reporter.env (install.ts --pi writes it), is read once, never into process.env, a copy of which
// Pi gives every command the model runs (pi src/utils/shell.ts:201-213):
//
//   PI_REPORTER_SERVER_URL     the dashboard server (default http://127.0.0.1:7487)
//   PI_REPORTER_TOKEN          the admin secret, sent as X-Sitrep-Token
//   PI_REPORTER_CAPTURE        off | trace | full: what of the session's record is sent (default trace); anything else reports nothing
//   PI_REPORTER_ACTIVITY_FEED  on unless "off", "false" or "0"
//
// Pi's sources are cited at earendil-works/pi v1.6.1, packages/coding-agent unless another package is named.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { VERSION, type ExtensionAPI, type ExtensionContext, type Part, type SessionEntry, type Usage } from '@earendil-works/pi-coding-agent';
import { pollRepo, type GitHeld } from '../../codex-reporter/src/git.js';
import { readMachine } from '../../codex-reporter/src/machine.js';
import { activityText, clip, clipFreeText, countsByTool, displayName, promptName, rawOf, shortName, summarizeCall, type QueuedRow } from '../../codex-reporter/src/report.js';
import { Transport, type Post } from '../../codex-reporter/src/transport.js';
import { errorKey } from '../../server/src/fleet/errorKey.js';
import { CAPTURE_LEVELS, callHash, checksOf, exitPassed, LIMITS, longLine, MAIN_LOOP, reporterOf } from '../../server/src/fleet/protocol.js';
import type { ActivityEntry, ActivityEvent, CaptureLevel, ContextFill, MachineInfo, ModelUsage, Report, RespondInfo, SessionReport } from '../../server/src/fleet/protocol.js';
import manifest from '../package.json' with { type: 'json' };

const PROVIDER = 'pi';
const NAME = reporterOf(PROVIDER);
/** codex-reporter's cadence: a pass every second, a heartbeat every 5 s, git every 10 s. */
const TICK_MS = 1000;
const HEARTBEAT_MS = 5000;
const GIT_POLL_MS = 10_000;
/** The last report's bound, the Claude plugin's for its own (mod/claude-reporter/hooks/register.ts END_FLUSH_MS). */
const END_MS = 1000;
const LOG_FILE = path.join(os.homedir(), '.sitrep', 'pi-reporter.log');
const ENV_FILE = path.join(os.homedir(), '.sitrep', 'pi-reporter.env');
const NO_CONTEXT: ContextFill = { tokens: null, window: null, percent: null };
/** Nothing is answered or sent to Pi from the dashboard (hermes-reporter main.ts:178). */
const OBSERVE_ONLY: RespondInfo = { level: 'off', accepts: [], limits: ['observe-only'] };
/** `ctx.mode` as `hostSurface` (types.ts:349): `-p` and `--mode json` are headless, the Claude plugin's word for `-p`. */
const SURFACE: Record<ExtensionContext['mode'], string> = { tui: 'terminal', print: 'headless', json: 'headless', rpc: 'rpc' };

/** A line with its UTC time, appended and never awaited: nothing goes to stdout or stderr, which would draw over Pi's terminal. */
const log = (line: string): void => fs.appendFile(LOG_FILE, `${new Date().toISOString()} ${line}\n`, () => {});

interface Config {
  serverUrl: string;
  token: string;
  capture: CaptureLevel;
  activityFeed: boolean;
}

/**
 * The env file through Node's own `--env-file` parser into a local object: a missing file is every default. A file that cannot be
 * read, or a capture value outside the three, gives the reason nothing is reported (codex-reporter stops on the latter,
 * config.ts:19-21).
 */
function readConfig(): Config | string {
  let env: NodeJS.Dict<string> = {};
  try {
    env = parseEnv(fs.readFileSync(ENV_FILE, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return `${ENV_FILE}: ${(err as Error).message}`;
  }
  const value = (key: string) => env[key]?.trim() ?? '';
  const capture = value('PI_REPORTER_CAPTURE').toLowerCase() || 'trace';
  if (!(CAPTURE_LEVELS as readonly string[]).includes(capture)) return `PI_REPORTER_CAPTURE: "${capture}" is not off, trace or full`;
  return {
    serverUrl: value('PI_REPORTER_SERVER_URL') || 'http://127.0.0.1:7487',
    token: value('PI_REPORTER_TOKEN'),
    capture: capture as CaptureLevel,
    activityFeed: !['off', 'false', '0'].includes(value('PI_REPORTER_ACTIVITY_FEED').toLowerCase()),
  };
}

/** Major, minor and patch of a version or a `>=` floor; null when it does not parse. */
const versionOf = (v: string): number[] | null => /^\D*(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? null;
const below = (a: number[], b: number[]): boolean => {
  const i = a.findIndex((part, k) => part !== b[k]);
  return i >= 0 && a[i]! < b[i]!;
};

/** One Agent of its own per protocol, keep-alive off: no dispatcher or proxy variable reaches it. */
const AGENTS: Record<string, http.Agent> = { 'http:': new http.Agent({ keepAlive: false }), 'https:': new https.Agent({ keepAlive: false }) };

/**
 * The transport's `Post` on `node:http`: Pi makes undici's global dispatcher a proxy agent, replaces `globalThis.fetch`
 * (src/core/http-dispatcher.ts:81-112) and copies its `httpProxy` setting into HTTP_PROXY (:45-50), so a `fetch` could carry the
 * secret to a proxy. It rejects with the signal's reason once that has aborted, else with `TypeError('fetch failed', { cause })`,
 * as `fetch` does, so serverCall's log reasons read the same (codex-reporter transport.ts:48-52).
 */
const post: Post = (url, { method, headers, body, signal }) =>
  new Promise((resolve, reject) => {
    const fail = (cause: unknown) => reject(signal.aborted ? signal.reason : new TypeError('fetch failed', { cause }));
    try {
      const target = new URL(url);
      const request = target.protocol === 'https:' ? https.request : http.request;
      const req = request(target, { method, headers, signal, agent: AGENTS[target.protocol] }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', fail);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status, ok: status >= 200 && status < 300, text: () => Promise.resolve(text) });
        });
      });
      req.on('error', fail);
      req.end(body);
    } catch (err) {
      fail(err);
    }
  });

/** A token count as Pi recorded it; anything else reads 0. */
const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** A message's text parts, or its thinking parts, as Pi reads a message's text (session-manager.ts:779-788). */
const textOf = (content: string | readonly Part[] | undefined, kind: 'text' | 'thinking' = 'text'): string =>
  typeof content === 'string'
    ? content
    : (content ?? []).flatMap((p) => (p.type === 'text' && kind === 'text' ? [p.text] : p.type === 'thinking' && kind === 'thinking' ? [p.thinking] : [])).join('\n');

/** The first line of Pi's error text, "Error" when it has none (src/modes/interactive/program-status-reporter.ts:12-14). */
const firstLine = (text: string | undefined): string => text?.split(/\r?\n/, 1)[0]?.trim() || 'Error';

/** The extension's entry: the version floor, the configuration, then one instance's handlers. */
export default function piReporter(pi: ExtensionAPI): void {
  try {
    const floor = versionOf(manifest.engines.pi);
    const running = versionOf(VERSION);
    if (floor && running && below(running, floor)) return log(`${NAME}: Pi ${VERSION} is below ${manifest.engines.pi} (run \`pi update\`); nothing is reported`);
    const config = readConfig();
    if (typeof config === 'string') return log(`${NAME}: ${config}; nothing is reported`);
    observe(pi, config);
  } catch (err) {
    log(`${NAME}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One extension instance, holding all its own state: Pi makes a new one at every `/reload` and session switch
 * (`session_shutdown`, then `session_start`; src/core/agent-session-runtime.ts:186-196, agent-session.ts:3841).
 */
function observe(pi: ExtensionAPI, config: Config): void {
  // The context of the latest handler, which the timers use, as Pi's own example does (examples/extensions/titlebar-spinner.ts:35-43).
  let ctx: ExtensionContext | null = null;
  let id = '';
  let hostSurface = 'terminal';
  let startedAt = 0;
  /** The session has a conversation, Pi's own test for writing its file (session-manager.ts:1171-1176): it is reported. */
  let started = false;
  let machine: MachineInfo | null = null;
  let transport: Transport | null = null;
  /** The last report the server answered, without its `sentAt` and events; the post in flight; the timers. */
  let sent: string | null = null;
  let posting: Promise<void> | null = null;
  let timers: NodeJS.Timeout[] = [];

  // The state, as Pi's own status machine keeps it (program-status-reporter.ts:41-77): a dialog first, then compaction, then the run.
  let runOpen = false;
  let compacting = false;
  let dialog: { reason: 'permission' | 'input'; note: string | null } | null = null;
  /** The run's result: null is "done"; an error's first line, its category and its key ("the latest response decides"). */
  let failure: { text: string; category: string; key: number } | null = null;
  let turn: { id: string; t0: number; queued: boolean } | null = null;
  let ended: string | null = null;

  // The entries walk, by Pi's getSessionStats rule: every entry, every branch (agent-session.ts:4363-4413).
  let walked = 0;
  let leaf: string | null | undefined;
  let conversation = false;
  let modelInEffect: string | null = null;
  let firstPrompt: string | null = null;
  let piName: string | undefined;
  let lastEntryAt = 0;
  let assistants = 0;
  let toolCalls = 0;
  let historyTool: string | null = null;
  const toolCounts = new Map<string, number>();
  const usage = new Map<string, ModelUsage>();
  let context = NO_CONTEXT;
  /** Null when the session already held a compaction at this instance's start: Pi's entry records no reason (session-manager.ts:91-104). */
  let blowouts: number | null = 0;

  // This instance's events: main-loop calls open, the newest call, failures in a row, the activity feed, the last event.
  const open = new Map<string, { t0: number; args: unknown }>();
  let lastTool: string | null = null;
  let toolFailures = 0;
  let activity: ActivityEntry[] = [];
  let lastEventAt = 0;

  // Git, as codex-reporter polls it (git.ts pollRepo); the files' base in this instance's memory.
  const repo: GitHeld = { placeCwd: null, projectRoot: null, repoName: null, git: null, files: null, gitBase: null };

  const logged = new Set<string>();
  /** Logged once per distinct message; never reaches Pi, as the Claude mod keeps its errors from the session (register.ts:4-7). */
  const failed = (err: unknown): void => {
    const line = `${NAME}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400);
    if (!logged.has(line)) log(line);
    logged.add(line);
  };
  /** A handler's own work, guarded; it returns nothing to Pi. */
  const guard =
    <E>(work: (event: E, c: ExtensionContext) => void) =>
    (event: E, c: ExtensionContext): void => {
      try {
        ctx = c;
        work(event, c);
      } catch (err) {
        failed(err);
      }
    };

  const watched = (): boolean => config.activityFeed && !!transport?.watch.includes(MAIN_LOOP);
  /** An activity entry, kept only while the last reply's `watch` lists the orchestrator (codex-reporter mapping.ts activityEntry). */
  function feed(entry: ActivityEntry): void {
    if (!watched()) return;
    activity.push(entry);
    if (activity.length > LIMITS.activityEntries) activity.splice(0, activity.length - LIMITS.activityEntries);
  }
  /** An event with a durable id, `<session>:main:<kind>:<t>:<key>` (codex-reporter mapping.ts:459-466). */
  function event(kind: ActivityEvent['kind'], text: string, t: number, key: string, data: Record<string, unknown> | null = null): void {
    transport?.push([{ id: `${id}:main:${kind}:${String(t)}:${key}`, t, kind, agentId: null, text: clip(text, LIMITS.text), data }]);
  }
  /** A row of the record, none at capture `off`. */
  const row = (r: QueuedRow): void => {
    if (config.capture !== 'off') transport?.pushRows([r]);
  };

  /** Reporting starts: git is read at once, not a poll interval later (codex-reporter main.ts sendReport). */
  function begin(): void {
    if (started) return;
    started = true;
    void pollGit();
  }

  /**
   * One entry's tokens under its model and tier. Pi's `input` already leaves out the cache, and its `cacheWrite` holds the
   * 1-hour writes (packages/ai/src/types.ts:477-479), split off as the protocol keeps them. Long is the server's line for the
   * model: a prompt over 100,000 tokens for Claude, over 200,000 for Gemini, else over 272,000 (protocol.ts longLine). An entry
   * without tokens adds no row.
   */
  function book(model: string, u: Usage): void {
    const input = n(u.input);
    const cacheRead = n(u.cacheRead);
    const write = n(u.cacheWrite);
    if (input + n(u.output) + cacheRead + write === 0) return;
    const w1h = Math.min(n(u.cacheWrite1h), write);
    const tier = input + cacheRead + write > longLine(model) ? 'long' : 'std';
    const key = `${tier}\u0000${model}`;
    let r = usage.get(key);
    if (!r) usage.set(key, (r = { model, tier, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } }));
    r.tokens.input += input;
    r.tokens.output += n(u.output);
    r.tokens.cacheRead += cacheRead;
    r.tokens.cacheWrite += write - w1h;
    r.tokens.cacheWrite1h += w1h;
  }

  /**
   * One entry: its usage (an assistant's under the model that answered, Pi's key, usage-totals.ts:69-71; a cache-warming entry
   * under its model; a summary under the model in effect, with which Pi summarizes, agent-session.ts:609-640; a tool's own
   * under `unknown`, unpriced, hermes-reporter's rule), its tool calls, the first prompt (Pi's fallback name in /resume,
   * session-manager.ts:846-857) and whether the session has a conversation.
   */
  function add(e: SessionEntry, c: ExtensionContext, atStart: boolean): void {
    lastEntryAt = Math.max(lastEntryAt, Date.parse(e.timestamp) || 0);
    if (e.type === 'model_change') modelInEffect = e.modelId;
    else if (e.type === 'usage') book(e.model, e.usage);
    else if (e.type === 'compaction' || e.type === 'branch_summary') {
      if (e.type === 'compaction' && atStart) blowouts = null;
      if (e.usage) book(modelInEffect ?? c.model?.id ?? 'unknown', e.usage);
    } else if (e.type === 'message') {
      const m = e.message;
      if (m.role === 'user') {
        conversation = true;
        firstPrompt ??= textOf(m.content) || null;
      } else if (m.role === 'assistant') {
        conversation = true;
        assistants++;
        modelInEffect = m.model;
        book(m.responseModel ?? m.model, m.usage);
        for (const p of m.content) {
          if (p.type !== 'toolCall') continue;
          toolCalls++;
          toolCounts.set(p.name, (toolCounts.get(p.name) ?? 0) + 1);
          historyTool = p.name;
        }
      } else if (m.role === 'toolResult' && m.usage) book('unknown', m.usage);
    }
  }

  /**
   * Reads the entries not yet read: every append moves the leaf (session-manager.ts:1205-1209) and entries are never changed or
   * removed (:1538-1545), so the walk goes on from where it stopped. Also the name and the context, which change only with an entry.
   */
  function walk(c: ExtensionContext, atStart = false): void {
    const sm = c.sessionManager;
    leaf = sm.getLeafId();
    const entries = sm.getEntries();
    for (; walked < entries.length; walked++) add(entries[walked]!, c, atStart);
    piName = sm.getSessionName();
    const fill = c.getContextUsage();
    context = fill ? { tokens: fill.tokens, window: fill.contextWindow, percent: fill.percent } : NO_CONTEXT;
    if (conversation) begin();
  }

  /** The session's state: a dialog first, then compaction, then the run (program-status-reporter.ts:108-115). */
  function state(): Pick<SessionReport, 'status' | 'waitReason' | 'waitNote' | 'endReason'> {
    if (ended !== null) return { status: 'done', waitReason: null, waitNote: null, endReason: ended };
    if (dialog) return { status: 'waiting', waitReason: dialog.reason, waitNote: dialog.note, endReason: null };
    if (runOpen || compacting) return { status: 'running', waitReason: null, waitNote: null, endReason: null };
    return { status: 'waiting', waitReason: 'idle', waitNote: null, endReason: null };
  }

  /** A full snapshot of the session. */
  function build(c: ExtensionContext, m: MachineInfo, now: number): Report {
    if (!watched()) activity = [];
    const projectRoot = repo.projectRoot;
    const latestTool = lastTool ?? historyTool;
    return {
      v: 1,
      sentAt: now,
      provider: PROVIDER,
      reporter: { name: NAME, version: manifest.version, engineVersion: VERSION, hostSurface },
      machine: m,
      session: {
        id,
        name: displayName(id, shortName(piName, 80) || promptName(firstPrompt, 80) || null, { git: repo.git, projectRoot }),
        ...state(),
        resumeId: id,
        startedAt,
        cwd: c.cwd,
        projectRoot,
        repoName: repo.repoName,
        git: repo.git,
        model: c.model ? clip(c.model.id, LIMITS.short) : null,
        // Pi's footer shows a thinking level only for a model that supports reasoning (footer.js:200-206).
        effort: c.model?.reasoning ? (c.thinkingLevel ?? null) : null,
        context,
        costUsd: null,
        // A known zero while Pi has recorded no tokens; the first LIMITS.usageModels rows, model ids cut.
        usageByModel: [...usage.values()].slice(0, LIMITS.usageModels).map((r) => ({ ...r, model: clip(r.model, LIMITS.short), tokens: { ...r.tokens } })),
        rateLimits: [],
        blowouts,
        toolFailures,
        plan: null,
        loop: {
          skills: [],
          lastTool: latestTool && clip(latestTool, LIMITS.short),
          toolCalls,
          toolCounts: countsByTool(toolCounts),
          steps: { done: assistants, total: null },
        },
        files: repo.files,
        attached: null,
        activityFeed: config.activityFeed,
        ...(activity.length ? { activity: [...activity] } : {}),
        respond: OBSERVE_ONLY,
        lastActivityAt: Math.max(lastEntryAt, lastEventAt) || null,
        toolOpen: open.size > 0,
      },
      agents: [],
      events: [],
    };
  }

  /** hermes-reporter's send (main.ts:311-334): a post when the report changed, when events or rows wait, or for the heartbeat. */
  async function send(c: ExtensionContext, m: MachineInfo, t: Transport, now: number): Promise<void> {
    const report = build(c, m, now);
    const body = JSON.stringify({ ...report, sentAt: 0, events: [] });
    const changed = body !== sent;
    if (!t.ready(now, changed)) return;
    if ((await t.send((events) => ({ ...report, events }), now)) !== 'later') sent = body;
  }

  /** Each second: the new entries when the leaf moved, then a report when one is due. */
  function tick(): void {
    try {
      if (!ctx) return;
      if (ctx.sessionManager.getLeafId() !== leaf) walk(ctx);
      if (started && machine && transport && !posting) posting = send(ctx, machine, transport, Date.now()).catch(failed).finally(() => (posting = null));
    } catch (err) {
      failed(err);
    }
  }

  /** Git in the session's folder, one read at a time (codex-reporter git.ts pollRepo). */
  async function pollGit(): Promise<void> {
    try {
      if (started && ctx) await pollRepo(repo, ctx.cwd);
    } catch (err) {
      failed(err);
    }
  }

  // ---- Pi's events (types.ts:781-1177) ----------------------------------------------------------------------------------

  pi.on('session_start', guard((_e, c) => {
    const sm = c.sessionManager;
    id = sm.getSessionId();
    hostSurface = SURFACE[c.mode] ?? c.mode;
    const header = Date.parse(sm.getHeader()?.timestamp ?? '');
    startedAt = Number.isFinite(header) ? header : Date.now();
    // A /reload mid-run starts the next instance while Pi works.
    runOpen = !c.isIdle();
    transport = new Transport(config.serverUrl, config.token, HEARTBEAT_MS, log, NAME, id, post);
    // An id that cannot be read: nothing is reported (hermes-reporter main.ts:376-381 stops in the same case).
    readMachine().then(
      (m) => (machine = m),
      (err: Error) => failed(`this machine's id cannot be read, so nothing is reported: ${err.message}`),
    );
    walk(c, true);
    timers = [setInterval(tick, TICK_MS), setInterval(() => void pollGit(), GIT_POLL_MS)];
    for (const timer of timers) timer.unref();
  }));

  pi.on('agent_start', guard(() => {
    const now = Date.now();
    lastEventAt = now;
    runOpen = true;
    failure = null;
    // SITREP's turn is Pi's run, agent_start to agent_settled: one Pi turn is one model request (docs/extensions.md:340-351).
    turn ??= { id: `turn:${String(now)}`, t0: now, queued: false };
  }));

  pi.on('message_end', guard(({ message: m }) => {
    const now = Date.now();
    lastEventAt = now;
    if (m.role === 'user') {
      begin();
      // The run's first user message, which Pi emits right after agent_start (packages/agent/src/agent-loop.ts:125-130).
      if (turn && !turn.queued) {
        turn.queued = true;
        row({ id: turn.id, kind: 'turn', agentId: null, t0: turn.t0, t1: null, end: null, ...rawOf(config.capture, { prompt: textOf(m.content) }) });
      }
    } else if (m.role === 'assistant') {
      begin();
      failure = m.stopReason === 'error' ? { text: firstLine(m.errorMessage), category: m.rawStopReason ?? 'error', key: m.timestamp } : null;
      const text = textOf(m.content);
      row({
        id: `req:${String(m.timestamp)}`,
        kind: 'request',
        agentId: null,
        t0: m.timestamp,
        t1: m.durationMs === undefined ? null : m.timestamp + m.durationMs,
        model: clip(m.responseModel ?? m.model, LIMITS.short),
        effort: m.thinkingLevel ?? null,
        tokens: { input: n(m.usage.input), output: n(m.usage.output), cacheRead: n(m.usage.cacheRead), cacheWrite: n(m.usage.cacheWrite) },
        stop: m.stopReason,
        ...rawOf(config.capture, { message: text, thinking: textOf(m.content, 'thinking') }),
      });
      if (text) feed({ at: now, kind: 'text', text: activityText(text) });
    }
  }));

  pi.on('tool_execution_start', guard(({ toolCallId, toolName, args, parentToolCallId }, c) => {
    const now = Date.now();
    lastEventAt = now;
    const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
    // Every edit, a nested call's too: the file changed. Its path as Pi resolves it (src/core/tools/path-utils.ts resolveToCwd).
    if ((toolName === 'edit' || toolName === 'write') && typeof a.path === 'string') {
      const given = a.path.startsWith('@') ? a.path.slice(1) : a.path;
      const home = given === '~' ? os.homedir() : given.startsWith('~/') ? path.join(os.homedir(), given.slice(2)) : given;
      const abs = path.resolve(c.cwd, home);
      if (abs.length <= LIMITS.path) event('edit', `editing ${path.basename(abs)}`, now, toolCallId, { path: abs });
    }
    // A call another tool made belongs to that call, as Pi keeps it out of the transcript (types.ts:400-417).
    if (parentToolCallId !== undefined) return;
    open.set(toolCallId, { t0: now, args });
    lastTool = toolName;
    feed({ at: now, kind: 'tool', text: summarizeCall(toolName, a) });
  }));

  pi.on('tool_execution_end', guard(({ toolCallId, toolName, result, isError, durationMs, parentToolCallId }, c) => {
    const now = Date.now();
    lastEventAt = now;
    if (parentToolCallId !== undefined) return;
    const start = open.get(toolCallId);
    open.delete(toolCallId);
    // No duration: the call never ran (a block, invalid arguments, an unknown tool), which Pi does not tell apart
    // (packages/agent/src/agent-loop.ts:550-580,754-763).
    const outcome = !isError ? 'ok' : c.signal?.aborted ? 'interrupted' : durationMs === undefined ? null : 'failed';
    if (outcome === 'ok') toolFailures = 0;
    else if (outcome === 'failed') toolFailures++;
    const shell = toolName === 'bash' || toolName === 'powershell';
    const structured = (result?.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : {}) as { exit_code?: unknown; output?: unknown };
    const output = textOf(result?.content);
    // A shell call's text is what the command printed, without Pi's status line (src/core/tools/bash.ts:435-445).
    const key = outcome === 'failed' ? errorKey(toolName, shell && typeof structured.output === 'string' ? structured.output : output, shell) : null;
    const input = start?.args === undefined ? '' : (JSON.stringify(start.args) ?? '');
    const exit = typeof structured.exit_code === 'number' ? structured.exit_code : null;
    // A call that never ran (no outcome) ran no check.
    const command = toolName === 'bash' && outcome !== null ? (start?.args as { command?: unknown } | null | undefined)?.command : null;
    const checks = typeof command === 'string' ? checksOf(command, outcome === 'interrupted' ? null : exitPassed(exit)) : [];
    row({
      id: toolCallId,
      kind: 'tool',
      agentId: null,
      t0: start?.t0 ?? now,
      t1: now,
      tool: clip(toolName, LIMITS.short),
      outcome,
      exit,
      callHash: callHash(toolName, input),
      errorHash: key === null ? null : createHash('sha256').update(key).digest('hex'),
      ...(checks.length > 0 ? { checks } : {}),
      ...rawOf(config.capture, { input, output }),
    });
  }));

  pi.on('session_before_compact', guard(() => {
    lastEventAt = Date.now();
    compacting = true;
  }));

  pi.on('session_compact', guard(({ compactionEntry: entry, reason }) => {
    const now = Date.now();
    lastEventAt = now;
    compacting = false;
    // codex-reporter's words (mapping.ts:572,637); a threshold compaction is an auto-compact, an overflow a window exceeded.
    if (reason === 'manual') return event('compact', 'manual compaction on the orchestrator', now, entry.id, { trigger: 'manual' });
    if (blowouts !== null) blowouts++;
    const count = blowouts === null ? '' : ` (blowout #${String(blowouts)})`;
    event('blow', `context window exceeded${count} on the orchestrator`, now, entry.id, { kind: reason === 'threshold' ? 'auto-compact' : 'window-exceeded', tokensBefore: entry.tokensBefore, tokensAfter: null });
  }));

  pi.on('session_compact_failed', guard(({ errorMessage, aborted }) => {
    const now = Date.now();
    lastEventAt = now;
    compacting = false;
    // Inside a run, an aborted compaction leaves no error and a failed one is the run's error (program-status-reporter.ts:59-62).
    if (runOpen && aborted) failure = null;
    else if (runOpen && errorMessage) failure = { text: firstLine(errorMessage), category: 'error', key: now };
  }));

  pi.on('ui_prompt_start', guard(({ kind, title }) => {
    const now = Date.now();
    lastEventAt = now;
    // A custom component is not a dialog: Pi shows it waiting only when its extension says so, which the event does not carry
    // (docs/tui.md:140). Confirm asks leave to do something; select, input and editor ask a question (docs/extensions.md:2891-2893).
    if (kind === 'custom') return;
    const note = title ? clipFreeText(firstLine(title), LIMITS.waitNote) || null : null;
    dialog = { reason: kind === 'confirm' ? 'permission' : 'input', note };
    event('wait', note ? `waiting on you: ${note}` : 'waiting on you', now, kind);
  }));

  pi.on('ui_prompt_end', guard(() => {
    lastEventAt = Date.now();
    dialog = null;
  }));

  pi.on('agent_settled', guard(({ aborted }) => {
    const now = Date.now();
    lastEventAt = now;
    runOpen = false;
    if (!aborted && failure) {
      // Pi's own error line (program-status-reporter.ts:12-14), its category the provider's stop reason.
      event('fail', clipFreeText(`turn ended with an error: ${failure.text}`, LIMITS.text), now, String(failure.key), { category: clip(failure.category, LIMITS.short) });
    }
    // A provider's refusal reaches Pi as an error (packages/ai/src/api/anthropic-messages.ts:1844-1848).
    const end = aborted ? 'aborted' : failure ? (failure.category === 'refusal' ? 'refusal' : 'error') : 'answer';
    if (turn) row({ id: turn.id, kind: 'turn', agentId: null, t0: turn.t0, t1: now, end });
    turn = null;
  }));

  // `/tree` can move the leaf back to an entry already read (session-manager.ts:1601-1606), with a summary appended.
  pi.on('session_tree', guard((_e, c) => walk(c)));

  /**
   * The last report: the timers stop, the entries are read once more, the session is done with Pi's reason (a /reload leaves it
   * as it is, and the next instance carries on under the same id); then the post in flight is awaited and the report sent until
   * nothing waits, the server does not take it, or END_MS have passed since the handler started (register.ts sessionEnded).
   */
  pi.on('session_shutdown', async ({ reason }, c) => {
    const deadline = Date.now() + END_MS;
    try {
      ctx = c;
      for (const timer of timers) clearInterval(timer);
      const m = machine;
      const t = transport;
      if (!started || !m || !t) return;
      walk(c);
      if (reason !== 'reload') ended = reason;
      const inTime = <T>(p: Promise<T>): Promise<T | 'late'> =>
        Promise.race([p, new Promise<'late'>((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()), 'late').unref())]);
      await inTime(posting ?? Promise.resolve());
      const last = (events: ActivityEvent[]): Report => ({ ...build(c, m, Date.now()), events });
      let outcome = await inTime(t.send(last, Date.now()));
      while (outcome === 'ok' && (t.queue.length > 0 || t.rowsPending())) outcome = await inTime(t.send(last, Date.now()));
    } catch (err) {
      failed(err);
    }
  });
}
