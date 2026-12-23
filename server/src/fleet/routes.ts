// The fleet API at /api/fleet, in single-owner mode. Reporters prove themselves with the admin secret in
// TOKEN_HEADER; reads are open on the LAN, or, while `requireSignInToView` is on, need the owner's sign-in or the admin secret in
// TOKEN_HEADER (`viewGate`); answering a session and the owner's admin actions need the owner's sign-in (respondRoutes.ts,
// adminRoutes.ts). Every refusal is JSON of one shape, `{ ok: false, error, path }`.
import express, { Router, type ErrorRequestHandler, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { setNewest, type Fleet } from './fleet.js';
import { checkReporter, serverBuild, serverVersion, supportFor } from './compat.js';
import { EXPORT_FORMATS, GROUP_KEYS, HISTORY_IDS, LIMITS, MACHINE_HEADER, MACHINE_ID, MAIN_LOOP, sessionKey, TOKEN_HEADER, validateReport, VIEW_GATED, type GroupKey, type RefusalView, type Report, type ReportReply, type SettingsBody } from './protocol.js';
import { FILTER_WORDS, type HistoryFilter } from './history.js';
import { apiRequestsOf, attributesOf, field, list, str } from './telemetry.js';
import { MAX_TRACES, protobuf, replyOf, resourceSpansOf, sessionsOf, statusOf, type Codec, type TraceState } from './otel.js';
import { rowView } from './db.js';
import { everyOf, type ActivityReply } from './activity.js';
import { identify, Lockout, ownerOf, sourceAddress, type Identity } from './auth.js';
import { fromThisOrigin, mountRespondRoutes, replyFor, signIns } from './respondRoutes.js';
import { PushSender } from './push.js';
import { mcpRoute } from './mcp.js';
import { localDay } from './days.js';
import { createAdminRouter } from './adminRoutes.js';
import { formatSse } from './sse.js';
import { silentLogger, type Logger } from '../logger.js';
import { parseBasePath } from '../basePath.js';

/** The server's own facts that Settings shows read-only; the start-up code fills them in. */
export type ServerFacts = Pick<SettingsBody['about'], 'host' | 'port' | 'allowedHosts' | 'logLevel'>;

export interface FleetRouterOptions {
  /** The admin secret. While it is set, POST /report, POST /v1/logs, POST /v1/traces, DELETE /sessions/:id and the reporters' answer routes need it. */
  token?: string | null;
  /** Where the router logs. It is never given a report body, the secret, or anything the owner typed but the name they signed in under. */
  logger?: Logger;
  /** The wrong-sign-in counter; the router makes its own when none is given. */
  lockout?: Lockout;
  /** Runs before the sign-in, to note a plain-HTTP connection; it always lets the request through. */
  onSignIn?: express.RequestHandler;
  /** The bind address, port, allowed hosts and log level, for Settings. */
  server?: ServerFacts;
  /** Optional mounted sub-path (e.g. `/sitrep`), normalized without trailing slash; empty at root. */
  basePath?: string;
}

export const BODY_LIMIT = '512kb';
/**
 * The body limit for Claude Code's telemetry: the OpenTelemetry Collector's default for an OTLP/HTTP receiver (confighttp
 * `max_request_body_size`, 20 MiB). One export carries up to hundreds of records of every event Claude Code emits.
 */
export const TELEMETRY_BODY_LIMIT = '20mb';

/** History's page: the sizes a request may ask for, and the size of one that asks for none. */
const HISTORY_PAGE = { sizes: [25, 50, 100], fallback: 50 };
/** Maximum sessions/rows a single `GET /admin/export?limit=N` request may cap to. */
const MAX_EXPORT_LIMIT = 100_000;
/** The refusals kept in memory for Machines, newest first, and the characters kept of each reason. */
const MAX_REFUSALS = 200;
const REASON_CHARS = 200;
/** Request bodies a reporter sends: JSON, under its own media type or any `+json` one. */
const JSON_TYPES = ['application/json', 'application/*+json'];

/** What `GET /stream` answers with before its first message. */
const STREAM_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};
/** The whole reply to a stream request past the hub's limit of clients. */
const STREAM_FULL = 'event: error\ndata: {"error":"too many clients"}\n\n';

/** A whole number from the query string; null when the value is absent or empty, 'bad' when it is anything but decimal digits. */
function count(v: unknown): number | null | 'bad' {
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return v === undefined || v === '' ? null : 'bad';
}

/** Who tokenCheck found a request to be; read only on routes behind it. */
function identityOf(res: Response): Identity {
  return res.locals.identity as Identity;
}

/** For log lines: the route a request matched, with its mount point (`/api/fleet/report`). */
const routeName = (req: Request): string => req.baseUrl + ((req.route as { path?: string } | undefined)?.path ?? req.path);

function refuse(res: Response, status: number, error: string, path: string): void {
  res.status(status).json({ ok: false, error, path });
}

/**
 * A refusal in the request's encoding: of a protobuf body (an app's OTLP traces), a `google.rpc.Status` in protobuf, as OTLP
 * requires of a 4xx or 5xx (opentelemetry.io/docs/specs/otlp, Failures); of any other, the JSON every route answers with.
 */
function refuseIn(req: Request, res: Response, status: number, error: string): void {
  if (!req.is('application/x-protobuf')) return refuse(res, status, error, '$');
  protobuf().then(
    (codec) => void res.status(status).type('application/x-protobuf').send(statusOf(codec, status, error)),
    () => refuse(res, status, error, '$'),
  );
}

/**
 * How a failed request is answered. What a body parser rejects (malformed JSON, a body over its limit, a bad charset) is the
 * client's 4xx, naming the limit the browser's routes (64kb) or the reporters' (BODY_LIMIT) set; anything else is a 500.
 */
function failureOf(err: { type?: string; status?: number; message?: string; limit?: unknown }): { status: number; error: string } {
  if (err.type === 'entity.too.large') return { status: 413, error: `body over ${typeof err.limit === 'number' && err.limit > 0 ? `${String(Math.round(err.limit / 1024))}kb` : BODY_LIMIT}` };
  if (err.type === 'entity.parse.failed') return { status: 400, error: 'malformed JSON' };
  const status = typeof err.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
  return { status, error: status === 500 ? 'internal error' : (err.type ?? 'bad request') };
}

/**
 * The machine a refused request names: its report's, when the body was read and has one, else MACHINE_HEADER's when that is a
 * machine id; a header that is not one is never recorded.
 */
function machineIn(body: unknown, header: string | undefined): Pick<RefusalView, 'machineId' | 'machineName'> {
  const m = (body as { machine?: { id?: unknown; name?: unknown } } | null | undefined)?.machine;
  const text = (v: unknown): string | null => (typeof v === 'string' ? v.slice(0, LIMITS.name) : null);
  return { machineId: text(m?.id) ?? (header !== undefined && MACHINE_ID.test(header) ? header : null), machineName: text(m?.name) };
}

/** Stores an accepted report and builds its reply: the reporter's standing, the loops being watched, and what waits for it. */
function acceptReport(fleet: Fleet, token: string | null, r: Report, owner: string | null): ReportReply {
  // The session's id on the server; the reply names it by the reporter's own.
  const key = fleet.ingest(r, owner).sessionId;
  const support = supportFor(r.reporter.name);
  return {
    ok: true,
    serverTime: fleet.now(),
    ackedEvents: r.events.length,
    ackedRows: r.rows?.length ?? 0,
    trace: fleet.settings.trace,
    sessionId: r.session.id,
    liveSessions: fleet.visibleCount(),
    serverVersion: serverVersion(),
    serverBuild: serverBuild(),
    reporterSupport: support,
    reporterCompat: checkReporter(r.reporter.version, support),
    watch: fleet.activity.watched(key),
    ...replyFor(fleet, token, key),
  };
}

/** The activity route's body: the viewer's lease taken or renewed with what it holds, or nothing while the feed is off or the session gone. */
function activityBody(fleet: Fleet, sessionId: string, loop: string, every: unknown): ActivityReply {
  const serverTime = fleet.now();
  if (!fleet.activity.on) return { entries: [], since: null, live: fleet.isLive(sessionId), enabled: false, serverTime };
  if (!fleet.isLive(sessionId)) return { entries: [], since: null, live: false, enabled: true, serverTime };
  return { ...fleet.activity.watch(sessionId, loop, everyOf(every)), live: true, enabled: true, serverTime };
}

/**
 * `GET /history?ids=`'s session ids, the key once per id, in the order given and each once: 'bad' past HISTORY_IDS. One not of
 * sessionKey's shape (a native id of up to LIMITS.id characters, `@`, a machine id) is left out, as an unknown one is.
 */
function sessionIds(v: unknown): string[] | 'bad' {
  const ids = [...new Set<unknown>(Array.isArray(v) ? v : [v])];
  if (ids.length > HISTORY_IDS) return 'bad';
  const shaped = (id: unknown): id is string => {
    if (typeof id !== 'string') return false;
    const at = id.lastIndexOf('@');
    return at > 0 && at <= LIMITS.id && MACHINE_ID.test(id.slice(at + 1));
  };
  return ids.filter(shaped);
}

/** A query value as machine ids, once or repeated: none when absent or empty, 'bad' unless each is a machine id. */
function machineIds(v: unknown): string[] | 'bad' {
  if (v === undefined || v === '') return [];
  const ids: unknown[] = Array.isArray(v) ? v : [v];
  return ids.every((id) => typeof id === 'string' && MACHINE_ID.test(id)) ? (ids as string[]) : 'bad';
}

type Refused = { error: string; path: string };

/** The server's local midnights either side of a `YYYY-MM-DD` day named by the query's `name`. */
function dayBounds(day: string, name: string): { from: number; until: number } | Refused {
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!ymd) return { error: `${name} must be YYYY-MM-DD`, path: `$.query.${name}` };
  const [year, month, date] = ymd.slice(1).map(Number) as [number, number, number];
  const midnight = new Date(year, month - 1, date);
  // Date quietly turns 2026-02-31 into March 3rd, so a day that does not exist shows when its parts are read back.
  if (midnight.getFullYear() !== year || midnight.getMonth() !== month - 1 || midnight.getDate() !== date) return { error: `${name} is not a real date`, path: `$.query.${name}` };
  return { from: midnight.getTime(), until: new Date(year, month - 1, date + 1).getTime() };
}

/** A filter word from the query: lower-cased and trimmed, absent when empty. */
const word = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim().toLowerCase().slice(0, LIMITS.text) : undefined);

/** A number from the query string, whole or not (a row's time); null when the value is absent or not a finite number. */
const time = (v: unknown): number | null => (typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

interface HistoryQuery {
  /** The first day and the last, the same when no range is asked, with the server's local midnights around them. */
  day: string;
  to: string;
  from: number;
  until: number;
  page: number;
  pageSize: number;
  machines: string[];
  filter: HistoryFilter;
  group: GroupKey | null;
}

/**
 * `GET /history`'s query, checked: the day (the server's `today` when none is named) or the range from it to `to`, the page
 * wanted, the machines it is narrowed to (none: every machine), the filter's words, and what to group by.
 */
function historyQuery(q: Request['query'], today: string): HistoryQuery | Refused {
  const day = q.day === undefined || q.day === '' ? today : typeof q.day === 'string' ? q.day : '';
  const first = dayBounds(day, 'day');
  if ('error' in first) return first;
  const to = typeof q.to === 'string' && q.to !== '' ? q.to : day;
  const last = dayBounds(to, 'to');
  if ('error' in last) return last;
  if (last.from < first.from) return { error: 'to must not be before day', path: '$.query.to' };
  const group = q.group === undefined || q.group === '' ? null : GROUP_KEYS.find((g) => g === q.group);
  if (group === undefined) return { error: `group must be one of ${GROUP_KEYS.join(', ')}`, path: '$.query.group' };
  const filter: HistoryFilter = Object.fromEntries(FILTER_WORDS.flatMap((name) => (word(q[name]) === undefined ? [] : [[name, word(q[name])]])));
  const page = count(q.page);
  const size = count(q.pageSize);
  if (page === 0 || page === 'bad' || size === 'bad' || (size !== null && !HISTORY_PAGE.sizes.includes(size))) {
    return { error: `page must be 1 or more and pageSize one of ${HISTORY_PAGE.sizes.join(', ')}`, path: '$.query' };
  }
  const machines = machineIds(q.machine);
  if (machines === 'bad') return { error: 'machine must be a machine id', path: '$.query.machine' };
  return { day, to, from: first.from, until: last.until, page: page ?? 1, pageSize: size ?? HISTORY_PAGE.fallback, machines, filter, group };
}

const LOG_SERVICE_ATTR = new Set(['service.name']);
const LOG_EVENT_ATTR = new Set(['event.name']);

/**
 * True when an OTLP/HTTP JSON logs body is demonstrably from a non-Claude OTel exporter (such as VS Code Copilot Chat sharing
 * one OTLP base endpoint with `/v1/traces`): at least one resourceLogs entry, every resource names a non-empty non-Claude
 * `service.name`, and no scope or log record names `claude_code.` or `api_request`. Ambiguous or Claude payloads return false
 * so a misconfigured Claude Code telemetry setup still fails loudly with 400 and shows in Machines.
 */
function isNonClaudeLogs(body: unknown): boolean {
  const resources = list(field(body, 'resourceLogs'));
  if (resources.length === 0) return false;
  for (const rl of resources) {
    const service = str(attributesOf(field(rl, 'resource'), LOG_SERVICE_ATTR).get('service.name'), LIMITS.short)?.trim();
    if (!service || service.toLowerCase().includes('claude')) return false;
    for (const sl of list(field(rl, 'scopeLogs'))) {
      const scope = field(field(sl, 'scope'), 'name');
      if (typeof scope === 'string' && scope.toLowerCase().includes('claude_code')) return false;
      for (const lr of list(field(sl, 'logRecords'))) {
        const rawBody = field(field(lr, 'body'), 'stringValue');
        const rawEvent = attributesOf(lr, LOG_EVENT_ATTR).get('event.name')?.stringValue;
        if (typeof rawBody === 'string' && rawBody.toLowerCase().startsWith('claude_code.')) return false;
        if (typeof rawEvent === 'string' && (rawEvent === 'api_request' || rawEvent.toLowerCase().startsWith('claude_code.'))) return false;
      }
    }
  }
  return true;
}

/** Settings' server facts when the start-up code gives none (tests). */
const NO_SERVER_FACTS: ServerFacts = { host: '', port: 0, allowedHosts: [], logLevel: '' };

export function createFleetRouter(fleet: Fleet, { token = null, logger = silentLogger, lockout, onSignIn, server = NO_SERVER_FACTS, basePath = '' }: FleetRouterOptions = {}): Router {
  const router = Router();
  const prefix = parseBasePath(basePath);
  const reportJson = express.json({ limit: BODY_LIMIT, type: JSON_TYPES });

  /** The refused reports, newest first, at most MAX_REFUSALS; Machines lists them with the refused exports (GET /refusals). */
  const refusals: RefusalView[] = [];
  const noteRefusal = (req: Request, status: number, reason: string, body?: unknown): void => {
    refusals.unshift({ at: fleet.now(), address: sourceAddress(req.ip), ...machineIn(body, req.get(MACHINE_HEADER)), status, reason: reason.slice(0, REASON_CHARS) });
    refusals.splice(MAX_REFUSALS);
  };
  /** The log line for a request turned away for its secret. */
  const logTokenRefusal = (req: Request, reason: string): void =>
    logger.warn(`sitrep: refused ${req.method} ${routeName(req)} from ${sourceAddress(req.ip)}: ${reason}`);

  /**
   * Claude Code exports every few seconds, so one fault recurs on every export: a refused export is kept as one entry per machine,
   * status and reason, whose time each repeat refreshes (so it stays in Machines' last hour while it lasts), apart from the /report
   * refusals so a repeat never replaces one of those, and logged (`log`, else the warning) only when its entry is new.
   */
  const telemetryRefusals = new Map<string, RefusalView>();
  const telemetryRefusal = (req: Request, status: number, reason: string, log?: () => void): void => {
    const machineId = machineIn(undefined, req.get(MACHINE_HEADER)).machineId;
    const text = reason.slice(0, REASON_CHARS);
    const key = `${machineId ?? ''}\u0000${String(status)}\u0000${text}`;
    const seen = telemetryRefusals.delete(key);
    telemetryRefusals.set(key, { at: fleet.now(), address: sourceAddress(req.ip), machineId, machineName: null, status, reason: text });
    if (telemetryRefusals.size > MAX_REFUSALS) telemetryRefusals.delete(telemetryRefusals.keys().next().value!);
    if (seen) return;
    if (log) log();
    else logger.warn(`sitrep: refused Claude Code telemetry from ${machineId ?? sourceAddress(req.ip)} (HTTP ${String(status)}): ${reason}`);
  };

  /**
   * Passes a request that carries the admin secret (every request while the server has none) and records who it is for the
   * handler. Any other is answered 401, and the refusal goes to `onRefused`, which logs it unless told otherwise.
   */
  const tokenCheck =
    (onRefused: (req: Request, reason: string) => void = logTokenRefusal): RequestHandler =>
    (req: Request, res: Response, next: NextFunction): void => {
      const who = identify(token, req.get(TOKEN_HEADER));
      if ('kind' in who) {
        res.locals.identity = who;
        return next();
      }
      onRefused(req, who.refused);
      refuseIn(req, res, 401, `missing or wrong ${TOKEN_HEADER}`);
    };
  const requireToken = tokenCheck();

  const signIn = signIns(fleet, token, prefix);
  /**
   * The sign-in to view: while `requireSignInToView` is on, a browser read without a live sign-in is refused before anything is
   * read or a stream opens. A request carrying the admin secret in TOKEN_HEADER passes too, as the reporters' routes take it (the
   * doctor script reads /state so): whoever holds it can sign in anyway. Signing in and out, `/respond/me` (whether the caller is
   * signed in), /health, the UI's files and the reporters' routes stay open, and the answer and admin routes keep their own check.
   */
  const viewGate: RequestHandler = (req, res, next) => {
    const who = identify(token, req.get(TOKEN_HEADER));
    const holdsSecret = 'kind' in who && who.kind === 'admin';
    if (!fleet.settings.requireSignInToView || holdsSecret || signIn.live(req, res)) return next();
    refuse(res, 401, VIEW_GATED, '$');
  };

  /** A body its parser turned away (too large, not JSON) is noted by `note`; the handler at the end of the router answers it. */
  const parserRefusal =
    (note: (req: Request, status: number, reason: string) => void): ErrorRequestHandler =>
    (err: Parameters<typeof failureOf>[0], req, _res, next) => {
      const { status, error } = failureOf(err);
      if (status < 500) note(req, status, error);
      next(err);
    };

  const reportTokenRefusal = (req: Request, reason: string): void => {
    logTokenRefusal(req, reason);
    noteRefusal(req, 401, reason);
  };
  router.post('/report', tokenCheck(reportTokenRefusal), reportJson, (req: Request, res: Response) => {
    const checked = validateReport(req.body);
    if (!checked.ok) {
      logger.warn(`sitrep: rejected report at ${checked.path}: ${checked.error}`);
      noteRefusal(req, 400, `${checked.path}: ${checked.error}`, req.body);
      return refuse(res, 400, checked.error, checked.path);
    }
    try {
      res.json(acceptReport(fleet, token, checked.report, ownerOf(identityOf(res))));
    } catch (err) {
      logger.error(`sitrep: ingest failed for session ${checked.report.session.id}: ${(err as Error).message}`);
      refuse(res, 500, 'ingest failed', '$');
    }
  }, parserRefusal(noteRefusal));

  // Claude Code's own telemetry, OTLP/HTTP JSON logs, whose `api_request` events are Claude's only source of usage; the
  // records name no machine, so MACHINE_HEADER does. Answered as OTLP has it (opentelemetry.io/docs/specs/otlp): 200 with `{}`, or
  // a partial success counting the `api_request` records rejected; neither is retried, nor a 4xx. A failed ingest is a 503, which
  // the exporter retries, safely: a request counted before is skipped by its id.
  const telemetryJson = express.json({ limit: TELEMETRY_BODY_LIMIT });
  router.post('/v1/logs', tokenCheck((req, reason) => telemetryRefusal(req, 401, reason)), telemetryJson, (req: Request, res: Response) => {
    const turnAway = (status: number, reason: string): void => {
      telemetryRefusal(req, status, reason);
      refuse(res, status, reason, '$');
    };
    if (!req.is('application/json')) {
      // Protobuf logs are not read, so whether they are Claude Code's or another app's sharing the endpoint is not known.
      const why = 'expected OTLP/HTTP JSON (protocol http/json)';
      const from = machineIn(undefined, req.get(MACHINE_HEADER)).machineId ?? sourceAddress(req.ip);
      telemetryRefusal(req, 415, why, () => logger.warn(`sitrep: refused OpenTelemetry logs from ${from} (HTTP 415): ${why}`));
      return refuse(res, 415, why, '$');
    }
    const rawMachine = req.get(MACHINE_HEADER);
    // Exporters sharing one OTLP base endpoint (e.g. VS Code Copilot Chat) also POST non-Claude logs here without MACHINE_HEADER;
    // ignore them silently only when every resource is demonstrably non-Claude, so a broken Claude Code config still fails loudly.
    if (rawMachine === undefined && isNonClaudeLogs(req.body)) return void res.json({});
    const machineId = rawMachine ?? '';
    if (!MACHINE_ID.test(machineId)) return turnAway(400, `missing or bad ${MACHINE_HEADER}`);
    const { requests, rejected } = apiRequestsOf(req.body, fleet.now());
    try {
      fleet.ingestRequests(machineId, requests);
    } catch (err) {
      const message = (err as Error).message;
      // Keyed by its message too, so a different failure on the same machine is shown and logged.
      telemetryRefusal(req, 503, `ingest failed: ${message}`, () => logger.error(`sitrep: telemetry ingest failed for machine ${machineId}: ${message}`));
      return refuse(res, 503, 'ingest failed', '$');
    }
    if (rejected === 0) return void res.json({});
    const missing = 'no request id, session id, model or token counts';
    // The rest were taken, but these records were refused and their usage is lost: Machines shows them like any refusal.
    telemetryRefusal(req, 200, `some api_request records (the rest were taken): ${missing}`);
    res.json({ partialSuccess: { rejectedLogRecords: String(rejected), errorMessage: `${String(rejected)} api_request records left out: ${missing}` } });
  }, parserRefusal(telemetryRefusal));

  // An app's OpenTelemetry traces (otel.ts), beside Claude Code's logs: the same secret and body limit, and refusals kept with
  // theirs. Protobuf or JSON, answered as OTLP has it, in the request's encoding: 200 with an empty response, or a partial success
  // counting the spans left out. Each session is stored as a report is (its rows a report's worth at a time), then its requests as
  // Claude Code's are, with the sums of the sessions it takes in, which then go. A failed ingest is a 503, which the exporter
  // retries, safely: a row stored again changes nothing, a request counted before is skipped by its id, and sums moved before
  // move nothing again.
  const traces = new Map<string, TraceState>();
  const traceRefusal = (req: Request, status: number, reason: string, log?: () => void): void =>
    telemetryRefusal(req, status, reason, log ?? (() => logger.warn(`sitrep: refused OpenTelemetry traces from ${sourceAddress(req.ip)} (HTTP ${String(status)}): ${reason}`)));
  const tracesBody = express.raw({ type: ['application/x-protobuf', 'application/json'], limit: TELEMETRY_BODY_LIMIT });
  router.post('/v1/traces', tokenCheck((req, reason) => traceRefusal(req, 401, reason)), tracesBody, (req: Request, res: Response, next: NextFunction) => {
    const turnAway = (status: number, reason: string): void => {
      traceRefusal(req, status, reason);
      refuseIn(req, res, status, reason);
    };
    const binary = Boolean(req.is('application/x-protobuf'));
    if (!binary && !req.is('application/json')) return turnAway(415, 'expected OTLP/HTTP protobuf or JSON');
    const store = (codec: Codec | null): void => {
      let spans: unknown[];
      try {
        spans = resourceSpansOf(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), codec);
      } catch {
        return turnAway(400, `malformed OTLP/HTTP ${binary ? 'protobuf' : 'JSON'}`);
      }
      const { sessions, rejected } = sessionsOf(spans, {
        now: fleet.now(), address: sourceAddress(req.ip), traces, stored: (key) => fleet.db.getSession(key), rows: (key) => fleet.db.rows(key, {}, -1).map(rowView),
        known: (key, id) => fleet.db.hasRow(key, id), quietMs: fleet.settings.lifecycle.removeAfterMs, record: fleet.settings.trace,
        captureServices: fleet.settings.otelCaptureServices, hasAdminToken: token !== null,
      });
      const owner = ownerOf(identityOf(res));
      let refused = 0;
      try {
        for (const { report, requests, spans: held, traces: own, absorbed } of sessions) {
          const rows = report.rows ?? [];
          const parts = Array.from({ length: Math.max(1, Math.ceil(rows.length / LIMITS.rows)) }, (_, i) => validateReport({ ...report, rows: rows.slice(i * LIMITS.rows, (i + 1) * LIMITS.rows) }));
          const bad = parts.flatMap((p) => (p.ok ? [] : [p]))[0];
          if (bad) {
            logger.warn(`sitrep: rejected OpenTelemetry session at ${bad.path}: ${bad.error}`);
            refused += held;
            continue;
          }
          const checked = parts.flatMap((p) => (p.ok ? [p.report] : []));
          for (const part of checked) fleet.ingest(part, owner);
          const sessionId = checked[0]!.session.id;
          const into = sessionKey(sessionId, report.machine.id);
          // Atomically transfer captured row texts, rows and feedback BEFORE moving usage and deleting absorbed sessions.
          for (const from of absorbed) fleet.db.transferSessionData(from, into);
          fleet.ingestRequests(report.machine.id, requests.map((r) => ({ ...r, sessionId })), report.provider, absorbed.map((from) => [from, into] as const));
          // The sessions its traces were before a span named it: their rows, texts, feedback and sums are its now.
          for (const from of absorbed) fleet.deleteSession(from);
          for (const [trace, state] of own) setNewest(traces, trace, state, MAX_TRACES);
        }
      } catch (err) {
        const message = (err as Error).message;
        traceRefusal(req, 503, `ingest failed: ${message}`, () => logger.error(`sitrep: OpenTelemetry traces ingest failed from ${sourceAddress(req.ip)}: ${message}`));
        return refuseIn(req, res, 503, 'ingest failed');
      }
      const why = [...(rejected > 0 ? ['GenAI spans with no trace or span id'] : []), ...(refused > 0 ? ['spans of a session the server could not read'] : [])].join('; ');
      // The rest were taken, but these spans are lost: Machines shows them like any refusal.
      if (why !== '') traceRefusal(req, 200, `some spans (the rest were taken): ${why}`);
      const reply = replyOf(codec, rejected + refused, why);
      if (Buffer.isBuffer(reply)) res.type('application/x-protobuf').send(reply);
      else res.json(reply);
    };
    (binary ? protobuf() : Promise.resolve(null)).then(store).catch(next);
  }, parserRefusal(traceRefusal));

  router.get('/state', viewGate, (_req, res) => void res.json(fleet.state()));

  // The agent tools (mcp.ts): read-only MCP over what /state and /sessions/:id serve. In order: the MCP specification's
  // rate limit on tool calls, 60 a minute per address (one fleet_status takes about 38 ms of the server), refused requests counted;
  // its Origin rule, met by the server's own (no Origin passes, another host's is refused); then the sign-in to view.
  const mcpLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false, message: { ok: false, error: 'too many requests', path: '$' } });
  const originCheck: RequestHandler = (req, res, next) => (fromThisOrigin(req) ? next() : refuse(res, 403, 'refused: not sent by this dashboard', '$'));
  router.all('/mcp', mcpLimiter, originCheck, viewGate, mcpRoute(fleet, logger, prefix));

  router.get('/stream', viewGate, (req, res) => {
    res.status(200);
    for (const [name, value] of Object.entries(STREAM_HEADERS)) res.setHeader(name, value);
    if (fleet.hub.isFull) return void res.end(STREAM_FULL);
    res.flushHeaders();
    req.socket.setNoDelay(true);
    req.socket.setTimeout(0);
    const sink = {
      write: (chunk: string): void => {
        // Throwing tells the hub this client has gone, and it is dropped: the response has ended, or is destroyed, which is also how
        // Node marks it when the client disconnects. (`res.writable` stays true after all three, so it cannot tell.)
        if (res.writableEnded || res.destroyed) throw new Error('stream closed');
        res.write(chunk);
      },
      end: (): void => void res.end(),
    };
    const id = fleet.hub.add(sink, formatSse('snapshot', fleet.state()));
    // No id: the client left while it was being added, so there is nothing to clean up.
    if (id === null) return;
    const leave = (): void => fleet.hub.remove(id);
    req.on('close', leave);
    res.on('error', leave);
  });

  router.get('/sessions/:id', viewGate, (req, res) => {
    const view = fleet.view(req.params.id);
    if (view) res.json(view);
    else refuse(res, 404, 'unknown session', '$.id');
  });

  /**
   * Kept text (a row's, an agent's whole prompt and answer, a search over either, an issue's error) is read only signed in.
   * A server with no admin secret has no sign-in and nothing closed, so there every reader may.
   */
  const readsKept = (req: Request, res: Response): boolean => token === null || signIn.live(req, res);
  const keptGate: RequestHandler = (req, res, next) => (readsKept(req, res) ? next() : refuse(res, 403, 'sign in to read kept text', '$'));

  // An agent's whole prompt and answer, fetched only when the UI opens them: at tens of kilobytes they stay out of the state and
  // the stream.
  router.get('/sessions/:id/agents/:agentId/text', viewGate, keptGate, (req, res) => {
    const texts = fleet.db.agentTexts(req.params.id, req.params.agentId);
    if (texts) res.json(texts);
    else refuse(res, 404, 'no full text for this agent', '$.agentId');
  });

  // The record. Rows are read by the page that shows them: the newest page, those stored after `after`, or the page
  // before `before`; never in the state or the stream.
  router.get('/sessions/:id/rows', viewGate, (req, res) => {
    const [after, before] = [count(req.query.after), count(req.query.before)];
    if (after === 'bad' || before === 'bad') return refuse(res, 400, 'bad query', '$.query');
    res.json(fleet.rows(req.params.id, { ...(after === null ? {} : { after }), ...(before === null ? {} : { before }) }));
  });

  // The files a session edited, from `since` (ms) on: what its Graph draws them from.
  router.get('/sessions/:id/edits', viewGate, (req, res) => {
    const since = time(req.query.since);
    if (req.query.since !== undefined && req.query.since !== '' && since === null) return refuse(res, 400, 'bad query', '$.query');
    res.json(fleet.edits(req.params.id, since ?? 0));
  });

  // The latest run of each known test or check command, for the page's facts.
  router.get('/sessions/:id/checks', viewGate, (req, res) => void res.json(fleet.checks(req.params.id)));

  // Kept text: one row's whole (`row`), or the first characters of each text of the rows started in [from, until) (TEXT_PREVIEW).
  router.get('/sessions/:id/text', viewGate, keptGate, (req, res) => {
    const [from, until] = [time(req.query.from), time(req.query.until)];
    if (typeof req.query.row === 'string' && req.query.row !== '') return void res.json({ texts: fleet.keptText(req.params.id, { row: req.query.row }) });
    if (from === null || until === null) return refuse(res, 400, 'expected row, or from and until', '$.query');
    res.json({ texts: fleet.keptText(req.params.id, { from, until }) });
  });

  router.get('/sessions/:id/feedback', viewGate, (req, res) => void res.json(fleet.feedback(req.params.id)));

  // The issues seen in two or more sessions; `&once` adds those seen in one. `?count`: only how many are open, for the number
  // beside History's sessions; no text is read for it.
  router.get('/issues', viewGate, (req, res) => {
    if (req.query.count !== undefined) return void res.json({ open: fleet.openIssues() });
    const state = (['open', 'closed', 'all'] as const).find((s) => s === (req.query.state ?? 'open'));
    if (state === undefined) return refuse(res, 400, 'state must be open, closed or all', '$.query.state');
    res.json(fleet.issues(state, readsKept(req, res), req.query.once !== undefined));
  });

  router.get('/issues/:key', viewGate, (req, res) => {
    const detail = fleet.issue(req.params.key, readsKept(req, res));
    if (detail) res.json(detail);
    else refuse(res, 404, 'unknown issue', '$.key');
  });

  // A loop's live activity (`@orchestrator` is the main loop). Each fetch takes or renews the viewer's lease for `every` seconds
  // and a margin, and the next report's reply asks the reporter for that loop's entries. Memory only; no secret.
  router.get('/sessions/:id/agents/:agentId/activity', viewGate, (req, res) => {
    const { id, agentId } = req.params;
    const known = fleet.db.getSession(id) !== undefined && (agentId === MAIN_LOOP || fleet.db.getAgents(id).some((a) => a.id === agentId));
    if (!known) return refuse(res, 404, 'unknown session or agent', '$.agentId');
    res.set('Cache-Control', 'no-store').json(activityBody(fleet, id, agentId, req.query.every));
  });

  // Deleting a session and every row under it takes the admin secret.
  router.delete('/sessions/:id', requireToken, ({ params }, res) => {
    if (!fleet.deleteSession(params.id)) return refuse(res, 404, 'unknown session', '$.id');
    res.json({ ok: true });
  });

  router.get('/events', viewGate, (req, res) => {
    const { sessionId } = req.query;
    const before = count(req.query.before);
    const limit = count(req.query.limit);
    if (before === 'bad' || limit === 'bad' || (sessionId !== undefined && typeof sessionId !== 'string')) return refuse(res, 400, 'bad query', '$.query');
    res.json({ events: fleet.events(Math.min(200, Math.max(1, limit ?? 50)), { sessionId: sessionId || null, before }) });
  });

  // Every day here is the server's local day, as Today and Week are; `today` is the server's today. With `ids`, the sessions named
  // (protocol HISTORY_IDS), and every other parameter is ignored.
  router.get('/history', viewGate, (req, res) => {
    if (req.query.ids !== undefined && req.query.ids !== '') {
      const ids = sessionIds(req.query.ids);
      if (ids === 'bad') return refuse(res, 400, `ids may name at most ${String(HISTORY_IDS)} sessions`, '$.query.ids');
      return void res.json({ sessions: fleet.historySessions(ids) });
    }
    const today = localDay(fleet.now());
    const q = historyQuery(req.query, today);
    if ('error' in q) return refuse(res, 400, q.error, q.path);
    const range = { day: q.day, to: q.to, today };
    const reader = readsKept(req, res);
    if (q.group !== null) return void res.json({ ...range, ...fleet.historyGroups(q.from, q.until, q.group, q.machines, q.filter, reader) });
    // A page past the end comes back as the last page.
    const { rows, total, page } = fleet.historyPage(q.from, q.until, q.page, q.pageSize, q.machines, q.filter, reader);
    res.json({ ...range, sessions: rows, total, page, pageSize: q.pageSize });
  });

  router.get('/health', (_req, res) => void res.json(fleet.health()));

  /** The server settings with their defaults, the server's facts, where the prices came from and the rows in use, and the models it could not price. */
  const settingsBody = (): SettingsBody => ({
    settings: fleet.settings,
    defaults: fleet.cfg.defaults,
    about: { version: serverVersion(), build: serverBuild(), ...server, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, startedAt: fleet.startedAt },
    prices: { ...fleet.pricing.source, rows: fleet.priceRows() },
    unpricedModels: fleet.unpricedModels(),
  });
  router.get('/settings', viewGate, (_req, res) => void res.json(settingsBody()));
  router.get('/refusals', viewGate, (_req, res) => void res.json({ refusals: [...refusals, ...telemetryRefusals.values()].sort((a, b) => b.at - a.at).slice(0, MAX_REFUSALS) }));

  // The notices follow every session broadcast (Fleet.broadcastSession) and are subscribed through the browser's routes.
  const push = new PushSender(fleet, token, logger, prefix);
  fleet.push = push;
  const access = mountRespondRoutes(router, { fleet, token, logger, lockout: lockout ?? new Lockout(fleet.now), onSignIn, requireToken, identityOf, signIns: signIn, push });
  // ADMIN_BASE, below the /api/fleet mount.
  /** History's selection as JSONL lines (Fleet.exportLines), for the signed-in or token-authed export; or why the query was refused. */
  const exportOf = (query: Request['query']): AsyncGenerator<string> | Refused => {
    const rawFormat = query.format;
    const format = rawFormat === undefined || rawFormat === '' ? 'raw' : EXPORT_FORMATS.find((f) => f === rawFormat);
    if (format === undefined) return { error: `format must be one of ${EXPORT_FORMATS.join(', ')}`, path: '$.query.format' };
    const limit = count(query.limit);
    if (limit === 'bad' || (limit !== null && (limit < 1 || limit > MAX_EXPORT_LIMIT))) {
      return { error: `limit must be a whole number from 1 to ${String(MAX_EXPORT_LIMIT)}`, path: '$.query.limit' };
    }
    const q = historyQuery(query, localDay(fleet.now()));
    return 'error' in q ? q : fleet.exportLines(q.from, q.until, q.machines, q.filter, format, limit);
  };
  router.use('/admin', createAdminRouter({ fleet, access, settingsBody, logger, exportOf }));

  router.use((_req, res) => refuse(res, 404, 'not found', '$'));

  const lastResort: ErrorRequestHandler = (err: Parameters<typeof failureOf>[0], req, res, _next) => {
    void _next;
    const { status, error } = failureOf(err);
    // A body too large or not JSON is the client's plain mistake; anything else is worth a line.
    if (err.type !== 'entity.too.large' && err.type !== 'entity.parse.failed') {
      logger.error(`sitrep: request failed (${String(status)}): ${err.type ?? err.message ?? 'error'} on ${req.method} ${routeName(req)}`);
    }
    refuseIn(req, res, status, error);
  };
  router.use(lastResort);

  return router;
}
