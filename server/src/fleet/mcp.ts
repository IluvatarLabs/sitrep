// The agent tools: two read-only MCP tools on one Streamable HTTP endpoint, mounted with the official MCP TypeScript
// SDK exactly as Uptime Kuma mounts its own on Express (louislam/uptime-kuma@8c079b8 server/routers/mcp-router.ts:41-87): one
// handler over a factory that builds a fresh McpServer per request, served statelessly, so nothing is shared between requests.
// The tools read only the views GET /state and GET /sessions/:id serve, by the dashboard's own rules (protocol.ts), and so return
// no ask content and no kept text. routes.ts puts the rate limit, the Origin rule and the sign-in to view in front.
import type { Request, RequestHandler } from 'express';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Fleet } from './fleet.js';
import { serverVersion } from './compat.js';
import { byWait, loopName, machineCostToday, needsYou, problemItems, splitDetached, stateCounts, stateOf, type MachineView, type Problem, type SessionView, type State } from './protocol.js';
import type { Logger } from '../logger.js';

/** The browser routes' body limit (respondRoutes.ts), read by the handler itself: a larger body is the SDK's 413. */
const BODY_LIMIT = 65_536;
/**
 * The address the client used, as Express reads it behind a trusted proxy (`req.protocol`) and the Host header, set
 * here on every request (whatever a client sent) for the factory: the adapter's own request URL is always `http://<Host>`
 * (@modelcontextprotocol/node@2.1.2 dist/index.mjs:386). Behind a trusted proxy that serves SITREP under a sub path and
 * strips it, its `X-Forwarded-Prefix` (e.g. `/sitrep`) is kept on the end, so the links open the page where the client sees it.
 */
const ORIGIN_HEADER = 'x-sitrep-origin';
/** A path prefix the proxy may name: one or more plain path segments, no query, no trailing slash once trimmed. */
const PREFIX = /^(\/[A-Za-z0-9._~-]+)+$/;

/**
 * The sub path a trusted proxy serves SITREP under, from `X-Forwarded-Prefix`; "" when there is none, when the request did not
 * come through a proxy Express trusts (the app's `trust proxy`, as `req.protocol` uses), or when the value is not a plain path.
 */
export function forwardedPrefix(req: Request): string {
  const raw = req.get('x-forwarded-prefix');
  if (!raw) return '';
  const trust = req.app.get('trust proxy fn') as ((addr: string, i: number) => boolean) | undefined;
  if (!trust?.(req.socket.remoteAddress ?? '', 0)) return '';
  const prefix = raw.split(',')[0].trim().replace(/\/+$/, '');
  return PREFIX.test(prefix) ? prefix : '';
}
/** What makes Codex run a tool without asking in its default mode, and Claude Code run calls in parallel. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const STATES = ['needs-you', 'working', 'idle', 'stuck', 'failed', 'done'] as const satisfies readonly State[];

/** Sent at `initialize`: Codex shows it as the tools' namespace, Claude Code keeps 4,096 characters of it. */
const INSTRUCTIONS =
  "SITREP's dashboard, read-only: the Claude Code, Codex and other agent sessions on every machine that reports to this server. " +
  'Call fleet_status first: what needs the user, what failed or is stuck, the machines with their plan windows, and a row per live ' +
  'session. session_detail gives one session, live or ended. Times are Unix epoch milliseconds (serverTime is now); costs are ' +
  'estimates in US dollars; null means unknown. Link the user to a session with its url. These tools cannot answer, message or ' +
  "change a session: the user does that in the dashboard or in the session's own app.";

/** One text block of compact JSON, as Uptime Kuma's `jsonResult` returns one (mcp-router.ts:26-35), unindented. */
const result = (payload: object): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
/** A call refused, in one sentence. */
const refusal = (sentence: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: sentence }] });

/** A session's asks not closed, without their content (AskSummary). */
const openAsks = (s: SessionView) => s.asks.filter((a) => a.state !== 'closed').map(({ kind, count, agentId, openedAt, state }) => ({ kind, count, agentId, openedAt, state }));

/** The machine a selector names: its exact id, else its whole name ignoring case; or why none. */
function pickMachine(machines: readonly MachineView[], selector: string): MachineView | string {
  const list = (ms: readonly MachineView[]): string => ms.map((m) => `${m.name} (${m.id})`).join(', ');
  const byId = machines.find((m) => m.id === selector);
  if (byId) return byId;
  const [named, ...more] = machines.filter((m) => m.name.toLowerCase() === selector.toLowerCase());
  if (named && more.length === 0) return named;
  return named ? `machines share the name "${selector}": ${list([named, ...more])}; name one by its id` : `unknown machine "${selector}"; machines: ${list(machines) || 'none'}`;
}

/** The rows' order: machine name, then name, then id (the Fleet's default, grouped by machine and sorted by name). */
const byMachineAndName = (a: SessionView, b: SessionView): number => a.machine.name.localeCompare(b.machine.name) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A problem as the tool returns it: failed or stuck session, stuck agent, or a file two loops edited (CollisionView). */
function problemOf(p: Problem, link: (id: string) => string): object {
  const base = { session: p.s.id, name: p.s.name, machine: p.s.machine.name, url: link(p.s.id) };
  if (p.type === 'agent') return { kind: 'stuck-agent', ...base, name: loopName(p.s, p.a.id), agent: p.a.id, lastActivityAt: p.a.lastActivityAt, toolOpen: p.a.toolOpen };
  if (p.type === 'collision') return { kind: 'shared-file', ...base, path: p.c.path, with: { session: p.c.sessionId, agent: p.c.agentId, name: p.c.name }, at: p.c.at };
  if (stateOf(p.s) === 'failed') return { kind: 'failed', ...base, errored: p.s.errored, toolFailures: p.s.toolFailures };
  return { kind: 'stuck', ...base, lastActivityAt: p.s.lastActivityAt, toolOpen: p.s.toolOpen };
}

/**
 * What needs the user, what failed or is stuck, the machines and a row per session on the wall, as the Now view has them. `machine`
 * narrows the sessions, and with them the counts, needs-you, problems and rows, and the machines, as Now's `m:` word does; `state`
 * narrows the rows alone, as the state bar's chips leave each other's counts whole. The short lists come first, so a client that
 * cuts a long result keeps them.
 */
function fleetStatus(fleet: Fleet, link: (id: string) => string, machine: string | undefined, state: State | undefined): CallToolResult {
  const all = fleet.liveViews();
  const machines = fleet.machines(all);
  const picked = machine === undefined ? null : pickMachine(machines, machine);
  if (typeof picked === 'string') return refusal(picked);
  const views = picked ? all.filter((s) => s.machine.id === picked.id) : all;
  const now = fleet.now();
  const kpis = fleet.kpis(all);
  const setAside = new Set(splitDetached(views, now, false).hidden);
  const counts = stateCounts(views, now, false);
  return result({
    serverTime: now,
    counts: { 'needs-you': counts['needs-you'], working: counts.working, idle: counts.idle, stuck: counts.stuck, failed: counts.failed, live: counts.all, background: setAside.size },
    costToday: kpis.costToday,
    unpricedSessions: kpis.unpricedSessions,
    needsYou: views
      .filter((s) => needsYou(s))
      .sort(byWait)
      .map((s) => ({ session: s.id, name: s.name, machine: s.machine.name, waitReason: s.waitReason, waitNote: s.waitNote, asks: openAsks(s), claim: s.claim, url: link(s.id) })),
    problems: problemItems(views).map((p) => problemOf(p, link)),
    machines: (picked ? [picked] : machines).map((m) => ({ ...m, costToday: machineCostToday(kpis, m.id) })),
    sessions: views
      .filter((s) => state === undefined || stateOf(s) === state)
      .sort(byMachineAndName)
      .map((s) => ({
        id: s.id,
        name: s.name,
        provider: s.provider,
        machine: s.machine.name,
        project: s.project,
        state: stateOf(s),
        background: setAside.has(s),
        waitReason: s.waitReason,
        waitNote: s.waitNote,
        asks: openAsks(s),
        claim: s.claim,
        model: s.model,
        effort: s.effort,
        context: s.context,
        costUsd: s.costUsd,
        costReason: s.costReason,
        costPartial: s.costPartial,
        errored: s.errored,
        agents: { total: s.agents.length, running: s.agents.filter((a) => a.status === 'running').length, stuck: s.agents.filter((a) => a.stuck).length },
        startedAt: s.startedAt,
        lastActivityAt: s.lastActivityAt,
        endReason: s.endReason,
        url: link(s.id),
      })),
  });
}

/**
 * One session, live or ended, as GET /sessions/:id serves it, without its charts' points. An id with `@` is the server's own
 * (protocol sessionKey); any other is the session's own id, which must name one stored session: one conversation on two
 * machines is two sessions.
 */
function sessionDetail(fleet: Fleet, link: (id: string) => string, id: string): CallToolResult {
  let key = id;
  if (!id.includes('@')) {
    const ids = fleet.db.sessionIdsByNative(id);
    if (ids.length > 1) return refusal(`${String(ids.length)} sessions have that id: ${ids.map((x) => `${x} on ${fleet.view(x)?.machine.name ?? 'an unknown machine'}`).join(', ')}`);
    key = ids[0] ?? '';
  }
  const view = fleet.view(key);
  if (!view) return refusal('unknown session');
  const { series, ...rest } = view;
  void series;
  // The view's own `background` is what the session waits on in the background (SessionView.background), part of what this tool
  // says it returns; a set-aside flag of that name would be overwritten by it.
  return result({ serverTime: fleet.now(), url: link(view.id), state: stateOf(view), ...rest });
}

/**
 * The endpoint's handler: the SDK's, bounded to BODY_LIMIT, its errors and the tools' logged by message alone, never a body or a header.
 * The SDK and zod load on the first request (Node's `import()`, whose modules Node caches), not at start, where a server that never
 * serves the tools paid their memory; the handler is built once, then. A failed load fails that request and
 * every later one, through `next` to the router's error handler (Express 4 passes a rejection on only that way): a 500, logged.
 */
export function mcpRoute(fleet: Fleet, logger: Logger): RequestHandler {
  const onerror = (error: Error): void => logger.warn(`sitrep: mcp: ${error.message}`);
  /** A tool's answer; an exception in it is "internal error" to the caller and its message in the log. */
  const guarded = (read: () => CallToolResult): CallToolResult => {
    try {
      return read();
    } catch (err) {
      onerror(err instanceof Error ? err : new Error(String(err)));
      return refusal('internal error');
    }
  };
  const load = async () => {
    const [{ createMcpHandler, McpServer }, { toNodeHandler }, z] = await Promise.all([import('@modelcontextprotocol/server'), import('@modelcontextprotocol/node'), import('zod')]);
    const handler = createMcpHandler(
      ({ requestInfo }) => {
        const origin = requestInfo?.headers.get(ORIGIN_HEADER) ?? '';
        const link = (id: string): string => `${origin}/#/s/${encodeURIComponent(id)}`;
        const server = new McpServer({ name: 'sitrep', version: serverVersion() }, { instructions: INSTRUCTIONS, capabilities: { tools: { listChanged: false } } });
        server.registerTool(
          'fleet_status',
          {
            title: 'Fleet status',
            description:
              'What needs the user (needsYou), what failed or is stuck (problems), each machine with its plan windows and spend today, and one row per live session with the state the dashboard shows, as its Now view has them. ' +
              'machine: a machine\'s id or whole name, narrows everything to that machine. state: narrows the rows to one state; counts, needsYou and problems stay whole.',
            inputSchema: z.object({ machine: z.string().min(1).max(64).optional(), state: z.enum(STATES).optional() }),
            annotations: READ_ONLY,
          },
          ({ machine, state }) => guarded(() => fleetStatus(fleet, link, machine, state)),
        );
        server.registerTool(
          'session_detail',
          {
            title: 'Session detail',
            description:
              'One session, live or ended: its state, what it waits on, plan, agents (task, status, last tool, failure, the first 400 characters of prompt and answer), files, git, collisions, messages between its agents, plan windows and resume command. ' +
              "id: a row's id from fleet_status, or the session's own id where only one session has it.",
            inputSchema: z.object({ id: z.string().min(1).max(300) }),
            annotations: READ_ONLY,
          },
          ({ id }) => guarded(() => sessionDetail(fleet, link, id)),
        );
        return server;
      },
      { maxRequestBodySize: BODY_LIMIT, onerror },
    );
    return toNodeHandler(handler, { maxRequestBodySize: BODY_LIMIT, onerror });
  };
  let node: ReturnType<typeof load> | undefined;
  return (req, res, next) => {
    req.headers[ORIGIN_HEADER] = `${req.protocol}://${req.get('host') ?? ''}${forwardedPrefix(req)}`;
    (node ??= load())
      .then((handle) => handle(req, res).catch((err: unknown) => onerror(err instanceof Error ? err : new Error(String(err)))))
      .catch(next);
  };
}
