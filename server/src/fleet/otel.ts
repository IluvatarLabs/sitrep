// OpenTelemetry traces from any app. One OTLP/HTTP traces export (opentelemetry.io/docs/specs/otlp, `POST /v1/traces`, binary
// protobuf or JSON) becomes, for each session in it, the Report a reporter would send and its model requests' tokens, which the
// route stores as it stores a report and Claude Code's requests (routes.ts), so every view reads these sessions as any harness's.
// The spans read are those the OpenTelemetry GenAI semantic conventions define (open-telemetry/semantic-conventions-genai@81b5d43,
// docs/gen-ai), read as the established OTel ingestion of LLM observability tools reads them. Only the attributes named here are
// read: prompts, completions, tool results and every other attribute are dropped and never stored or logged. A tool call's
// arguments are read only to be hashed, as a reporter hashes a call's input, and a failed span's status message only to key its
// issue.
import { createHash } from 'node:crypto';
import type { Type } from 'protobufjs/light.js';
import { serverVersion } from './compat.js';
import type { SessionRow } from './db.js';
import { callHash, errorKey, LIMITS, longLine, reporterOf, sessionKey, type MachineInfo, type Report, type TraceRow, type UsageTokens } from './protocol.js';
import { attributesOf, count, field, list, ms, str, type AnyValue, type ApiRequest } from './telemetry.js';

/**
 * The part of OTLP's protobuf schema read here, with its field numbers (open-telemetry/opentelemetry-proto:
 * collector/trace/v1/trace_service.proto, trace/v1/trace.proto, resource/v1/resource.proto, common/v1/common.proto); protobufjs
 * skips every other field. Fields carry OTLP/JSON's names, so both encodings decode to one shape, ids aside: bytes here, hex in JSON.
 */
const repeated = (type: string, id: number) => ({ rule: 'repeated', type, id });
const SCHEMA = {
  nested: {
    Request: { fields: { resourceSpans: repeated('ResourceSpans', 1) } },
    ResourceSpans: { fields: { resource: { type: 'Resource', id: 1 }, scopeSpans: repeated('ScopeSpans', 2) } },
    Resource: { fields: { attributes: repeated('KeyValue', 1) } },
    ScopeSpans: { fields: { spans: repeated('Span', 2) } },
    Span: {
      fields: {
        traceId: { type: 'bytes', id: 1 }, spanId: { type: 'bytes', id: 2 }, parentSpanId: { type: 'bytes', id: 4 }, name: { type: 'string', id: 5 },
        startTimeUnixNano: { type: 'fixed64', id: 7 }, endTimeUnixNano: { type: 'fixed64', id: 8 }, attributes: repeated('KeyValue', 9), status: { type: 'Status', id: 15 },
        flags: { type: 'fixed32', id: 16 },
      },
    },
    Status: { fields: { message: { type: 'string', id: 2 }, code: { type: 'int32', id: 3 } } },
    KeyValue: { fields: { key: { type: 'string', id: 1 }, value: { type: 'AnyValue', id: 2 } } },
    AnyValue: { fields: { stringValue: { type: 'string', id: 1 }, intValue: { type: 'int64', id: 3 }, doubleValue: { type: 'double', id: 4 }, arrayValue: { type: 'ArrayValue', id: 5 } } },
    ArrayValue: { fields: { values: repeated('AnyValue', 1) } },
    Response: { fields: { partialSuccess: { type: 'PartialSuccess', id: 1 } } },
    PartialSuccess: { fields: { rejectedSpans: { type: 'int64', id: 1 }, errorMessage: { type: 'string', id: 2 } } },
    // google/rpc/status.proto, the body OTLP requires of a 4xx or 5xx answer; its `details` are not sent.
    RpcStatus: { fields: { code: { type: 'int32', id: 1 }, message: { type: 'string', id: 2 } } },
  },
};

export type Codec = Record<'request' | 'response' | 'status', Type>;
let codec: Promise<Codec> | undefined;

/**
 * protobufjs and the schema, loaded at the first protobuf export (Node's `import()`, as mcp.ts loads the MCP SDK), not at start,
 * where a server that never takes one would pay their memory. A failed load fails that export and every later one: a 500.
 */
export const protobuf = (): Promise<Codec> =>
  (codec ??= import('protobufjs/light.js').then(({ default: pb }) => {
    const root = pb.Root.fromJSON(SCHEMA);
    return { request: root.lookupType('Request'), response: root.lookupType('Response'), status: root.lookupType('RpcStatus') };
  }));

/** The gRPC code of an HTTP status, as the OpenTelemetry Collector maps one (internal/statusutil/helper.go:16-37); else Unknown. */
const RPC_CODES: Readonly<Record<number, number>> = { 400: 3, 401: 16, 403: 7, 404: 12, 429: 8, 502: 14, 503: 14, 504: 14 };

/** A refusal of a protobuf export, as OTLP has it: a `google.rpc.Status` with the code and message. */
export const statusOf = (binary: Codec, httpStatus: number, message: string): Buffer =>
  Buffer.from(binary.status.encode(binary.status.fromObject({ code: RPC_CODES[httpStatus] ?? 2, message })).finish());

/** An export's resource spans: protobuf with its 64-bit numbers as decimal strings, as OTLP/JSON writes them, else JSON. Throws on a body that is neither. */
export function resourceSpansOf(body: Buffer, binary: Codec | null): unknown[] {
  const decoded: unknown = binary ? binary.request.toObject(binary.request.decode(body), { longs: String }) : JSON.parse(body.toString('utf8'));
  return list(field(decoded, 'resourceSpans'));
}

/** OTLP's success in the request's encoding: an empty response, or a partial success counting the spans left out and why. */
export function replyOf(binary: Codec | null, rejected: number, why: string): Buffer | object {
  const body = rejected === 0 ? {} : { partialSuccess: { rejectedSpans: String(rejected), errorMessage: `${String(rejected)} spans left out: ${why}` } };
  return binary ? Buffer.from(binary.response.encode(binary.response.fromObject(body)).finish()) : body;
}

/** The traces remembered at most, so a trace's later spans join its session; the oldest goes first. */
export const MAX_TRACES = 5000;

const RESOURCE = new Set(['service.name', 'service.version', 'host.name', 'os.description', 'os.type']);
/**
 * A session's id: the first of these a span of its trace carries. The GenAI conventions' conversation first, as SITREP's session
 * is a conversation, then the session ids observability SDKs set: `session.id`, and the Vercel AI SDK's metadata key.
 */
const SESSION_KEYS = ['gen_ai.conversation.id', 'session.id', 'ai.telemetry.metadata.sessionId'];
const USAGE = ['input_tokens', 'prompt_tokens', 'output_tokens', 'completion_tokens', 'cache_read.input_tokens', 'cache_creation.input_tokens', 'cache_write.input_tokens'];
const SPAN = new Set([
  ...SESSION_KEYS, ...USAGE.map((k) => `gen_ai.usage.${k}`), 'gen_ai.operation.name', 'gen_ai.request.model', 'gen_ai.response.model', 'gen_ai.request.reasoning.level',
  'gen_ai.response.finish_reasons', 'gen_ai.response.id', 'gen_ai.agent.name', 'gen_ai.tool.name', 'gen_ai.tool.call.id', 'gen_ai.tool.call.arguments',
  'error.type',
]);
/** A model request's operations: the conventions' inference and embeddings, and two older names instrumentations still send. */
const REQUESTS = new Set(['chat', 'text_completion', 'generate_content', 'realtime_inference', 'embeddings', 'completion', 'generate']);

interface Span {
  /** It has a trace and a span id; `trace` and `id` are '' when it does not. */
  valid: boolean;
  trace: string;
  id: string;
  /** Its app's root: it has no parent, or its parent is another process's (a trace that crossed services). */
  root: boolean;
  /** Its parent's span id; null when it has none. */
  parent: string | null;
  name: string;
  t0: number;
  t1: number;
  attrs: Map<string, AnyValue>;
  kind: 'request' | 'tool' | 'other' | null;
  /** A tool call only by the tool or call it names, with no operation named. */
  implied: boolean;
  /** It ended in an error: an Error status, or `error.type`, which the GenAI spans set on one (Recording Errors). */
  failed: boolean;
  /** Its status's message: read only to key a failed call's issue. */
  why: string | null;
}

/** A trace or span id of `bytes` bytes as lower-case hex (OTLP/JSON's form; protobuf's is the bytes); null when absent, misshapen or all zeros. */
function idOf(v: unknown, bytes: number): string | null {
  const hex = typeof v === 'string' ? v.toLowerCase() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : '';
  return hex.length === 2 * bytes && /^[0-9a-f]*[1-9a-f][0-9a-f]*$/.test(hex) ? hex : null;
}

const text = (a: Map<string, AnyValue>, key: string, max: number = LIMITS.short): string | null => str(a.get(key), max);
/**
 * A request's finish reason: the first entry of OTel's string array, or of a JSON array sent as a string (Goose's
 * `'["stop"]'`), or a bare string. A string that starts as an array but does not parse as one names no reason: null.
 */
function finishReasonOf(v: AnyValue | undefined): string | null {
  const fromArray = str(list(field(v?.arrayValue, 'values'))[0] as AnyValue | undefined, LIMITS.short);
  if (fromArray !== null) return fromArray;
  const raw = str(v, LIMITS.short);
  if (raw === null || !raw.startsWith('[')) return raw;
  try {
    const first = list(JSON.parse(raw))[0];
    return typeof first === 'string' && first !== '' ? first.slice(0, LIMITS.short) : null;
  } catch {
    return null;
  }
}

/** A request's model: the one that answered (`gen_ai.response.model`) before the one asked for. */
const modelOf = (a: Map<string, AnyValue>): string | null => text(a, 'gen_ai.response.model') ?? text(a, 'gen_ai.request.model');

/**
 * A span as the record reads it. Its kind is from `gen_ai.operation.name`; with no operation named, a tool call when it names a
 * tool or a call (as Pydantic AI's do), else a model request when it names a model, in the established ingestion's order: a model
 * request, a tool call, another GenAI operation, or null for a span the conventions do not cover. A tool call by name alone that
 * sits inside a named one of the same tool is that call's own step (stepOf).
 */
function spanOf(s: unknown, now: number): Span {
  const attrs = attributesOf(s, SPAN);
  const op = text(attrs, 'gen_ai.operation.name');
  const named = op ?? (text(attrs, 'gen_ai.tool.name') ?? text(attrs, 'gen_ai.tool.call.id') ? 'execute_tool' : null);
  const kind = named === 'execute_tool' ? 'tool' : named !== null ? (REQUESTS.has(named) ? 'request' : 'other') : modelOf(attrs) === null ? null : 'request';
  const [trace, id, parent] = [idOf(field(s, 'traceId'), 16), idOf(field(s, 'spanId'), 8), idOf(field(s, 'parentSpanId'), 8)];
  const status = field(s, 'status');
  const message = field(status, 'message');
  const t0 = ms(field(s, 'startTimeUnixNano')) ?? now;
  return {
    valid: trace !== null && id !== null,
    trace: trace ?? '',
    id: id ?? '',
    // SpanFlags (trace.proto): 0x100, whether the parent's being remote is known, and 0x200, that it is.
    root: parent === null || (Number(field(s, 'flags') ?? 0) & 0x300) === 0x300,
    parent,
    name: typeof field(s, 'name') === 'string' ? (field(s, 'name') as string) : '',
    t0,
    t1: ms(field(s, 'endTimeUnixNano')) ?? t0,
    attrs,
    kind,
    implied: op === null && kind === 'tool',
    failed: field(status, 'code') === 2 || text(attrs, 'error.type') !== null,
    why: typeof message === 'string' && message.trim() !== '' ? message : null,
  };
}

/**
 * A model request's tokens as SITREP counts them, input without its cached part: the conventions count cache reads and writes in
 * `input_tokens` (client-inference.md, note 30); the older names are read too. Output stays whole, reasoning included, since
 * every output token is priced at the output rate. The counts a span has are priced and one it leaves out is 0 (an embedding
 * has no output; the conventions set a cache count only when not zero). Null with neither an input nor an output count.
 */
function tokensOf(a: Map<string, AnyValue>): UsageTokens | null {
  const n = (k: string): number | null => count(a.get(`gen_ai.usage.${k}`));
  const [input, output] = totalsOf(a);
  if (input === null && output === null) return null;
  const [cacheRead, cacheWrite] = [n('cache_read.input_tokens') ?? 0, n('cache_creation.input_tokens') ?? n('cache_write.input_tokens') ?? 0];
  return { input: Math.max(0, (input ?? 0) - cacheRead - cacheWrite), output: output ?? 0, cacheRead, cacheWrite, cacheWrite1h: 0 };
}

/** The completion a model request span reports, by the id the conventions give it (`gen_ai.response.id`); null when it names none. */
const responseOf = (s: Span): string | null => str(s.attrs.get('gen_ai.response.id'), Number.MAX_SAFE_INTEGER);

/** A request span's input count, cached part included, and its output count, each null when it reports none. */
function totalsOf(a: Map<string, AnyValue>): [number | null, number | null] {
  const n = (k: string): number | null => count(a.get(`gen_ai.usage.${k}`));
  return [n('prompt_tokens') ?? n('input_tokens'), n('completion_tokens') ?? n('output_tokens')];
}

/** Token usage key pairs where an inner span may use the newer or older name while the outer used the other. */
const TOKEN_ALIASES: readonly [string, string][] = [
  ['gen_ai.usage.input_tokens', 'gen_ai.usage.prompt_tokens'],
  ['gen_ai.usage.output_tokens', 'gen_ai.usage.completion_tokens'],
  ['gen_ai.usage.cache_write.input_tokens', 'gen_ai.usage.cache_creation.input_tokens'],
];

/** Merges inner's attributes over outer's, dropping outer's older or newer token synonym when inner reports the other. */
function mergeAttrs(outer: Map<string, AnyValue>, inner: Map<string, AnyValue>): Map<string, AnyValue> {
  const merged = new Map(outer);
  for (const [a, b] of TOKEN_ALIASES) {
    const hasA = count(inner.get(a)) !== null;
    const hasB = count(inner.get(b)) !== null;
    if (hasA && !hasB) merged.delete(b);
    else if (hasB && !hasA) merged.delete(a);
  }
  for (const [k, v] of inner) merged.set(k, v);
  return merged;
}

/**
 * Whether a model request span directly inside another can be the same request: the same operation, no other response, and,
 * when neither names a response, no other input or output count than the outer reports. Where one names it, counts are no
 * test: two reports of one response can count its input by different rules, with its cached part or without.
 */
function sameRequest(inner: Span, outer: Span): boolean {
  const differ = (a: string | number | null, b: string | number | null): boolean => a !== null && b !== null && a !== b;
  const [mine, theirs] = [responseOf(inner), responseOf(outer)];
  const [counts, outerCounts] = [totalsOf(inner.attrs), totalsOf(outer.attrs)];
  const sameCounts = mine !== null || theirs !== null || (!differ(counts[0], outerCounts[0]) && !differ(counts[1], outerCounts[1]));
  return text(inner.attrs, 'gen_ai.operation.name') === text(outer.attrs, 'gen_ai.operation.name') && !differ(mine, theirs) && sameCounts;
}

/**
 * Whether a span is its parent's own step rather than a call of its own: a tool span that names a tool but no operation, inside
 * a tool call that names its operation and the same tool (Qwen Code's execution span inside its `execute_tool` span).
 */
function stepOf(s: Span, parent: Span): boolean {
  if (s.trace !== parent.trace || s.kind !== 'tool' || parent.kind !== 'tool') return false;
  const tool = text(s.attrs, 'gen_ai.tool.name', Number.MAX_SAFE_INTEGER);
  return s.implied && !parent.implied && tool !== null && tool === text(parent.attrs, 'gen_ai.tool.name', Number.MAX_SAFE_INTEGER);
}

type Source = ReturnType<typeof sourceOf>;

/**
 * Who sent an export, from its resource: its harness, the app's version and its machine. The harness is `service.name` as
 * PROVIDER_NAME takes a name: lower case, each run of other characters one hyphen, from its first letter, at most 32 characters
 * (an SDK's default `unknown_service:python3` reads unknown-service-python3). The machine is `host.name`, else the address the
 * export came from, the one fact the server then has of the sender, as it names a refused sender by it; its id is the name's
 * SHA-256, cut to MACHINE_ID's 32 characters.
 */
function sourceOf(r: Map<string, AnyValue>, address: string) {
  const service = text(r, 'service.name');
  const provider = (service ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 32).replace(/-+$/, '') || 'otel';
  const name = text(r, 'host.name', 255)?.trim() || address;
  const machine: MachineInfo = { name, id: createHash('sha256').update(name).digest('hex').slice(0, 32), os: text(r, 'os.description', LIMITS.os) ?? text(r, 'os.type', LIMITS.os) };
  return { provider, service, version: text(r, 'service.version'), machine };
}


/** A trace as the route keeps it between exports: the app it is of, its session's id, whether its turn is open, and when it was last heard from. */
export interface TraceState {
  source: Source;
  session: string;
  open: boolean;
  at: number;
}

/** One session of an export, for the route to store: its report and its model requests' tokens, the spans it holds, and its traces. */
export interface TraceSession {
  report: Report;
  /** Counted under the session id its report is stored with. */
  requests: Omit<ApiRequest, 'sessionId'>[];
  spans: number;
  /** Each of its traces, as the route keeps it from now on. */
  traces: [string, TraceState][];
  /**
   * The stored sessions (the server's keys) that its traces were before a span named this one: their rows are in its report, and
   * the route moves their request sums here and removes them.
   */
  absorbed: string[];
}

export interface TraceContext {
  now: number;
  /** The address the export came from. */
  address: string;
  /** The traces of earlier exports. */
  traces: ReadonlyMap<string, TraceState>;
  /** A stored session, by the server's key. */
  stored: (key: string) => SessionRow | undefined;
  /** A stored session's rows, oldest first. */
  rows: (key: string) => TraceRow[];
  /** Whether a stored session holds a row of this id. */
  known: (key: string, rowId: string) => boolean;
  /** The server's silence rule: an open trace not heard from for this long is open no more. */
  quietMs: number;
  /** Whether the server keeps the record: without its rows, a call sent again cannot be told from a new one. */
  record: boolean;
}

const sameApp = (a: Source, b: Source): boolean => a.provider === b.provider && a.machine.id === b.machine.id;
const namedBy = (s: Span): string | undefined => SESSION_KEYS.map((k) => text(s.attrs, k, LIMITS.id)).find((v): v is string => v !== null);

/**
 * The sessions of an export, and how many GenAI spans it lacked a trace or span id for. A trace is one unit, of the app whose
 * GenAI spans it holds (the first seen, in an earlier export or here): its session takes that app's harness and machine, and
 * another service's spans in it count only for their GenAI spans, none of them as the turn's root. Its session is the first that any of its spans names
 * (SESSION_KEYS), whatever their order, as the established ingestion takes a trace's session from whichever span carries it;
 * until a span names one, the trace is a session of its own, which the session named later takes whole (sessionOf). A trace
 * counts once a GenAI span of it has come.
 */
export function sessionsOf(resourceSpans: readonly unknown[], ctx: TraceContext): { sessions: TraceSession[]; rejected: number } {
  const { now, address, traces } = ctx;
  let rejected = 0;
  const resources = resourceSpans.map((rs) => {
    const spans: Span[] = [];
    for (const s of list(field(rs, 'scopeSpans')).flatMap((ss) => list(field(ss, 'spans')))) {
      const span = spanOf(s, now);
      if (span.valid) spans.push(span);
      else if (span.kind !== null) rejected++;
    }
    return { source: sourceOf(attributesOf(field(rs, 'resource'), RESOURCE), address), spans };
  });
  // A span that is its parent's own step (stepOf) is nested under it as an observability tool's trace tree shows it, not a second
  // call: it neither adds a row nor counts a failure again. Only a parent in the same export is seen.
  const all = resources.flatMap(({ spans }) => spans);
  const byId = new Map(all.map((s) => [`${s.trace}/${s.id}`, s] as const));
  const parentOf = (s: Span): Span | undefined => byId.get(`${s.trace}/${s.parent ?? ''}`);
  const steps = all.filter((s) => {
    const parent = parentOf(s);
    return parent !== undefined && stepOf(s, parent);
  });
  // One model request in two spans, as Goose reports each: a request span directly inside another that can be the same request
  // (sameRequest; an embedding inside a chat is a call of its own), and is the only one inside it that can, or the only one that
  // names the outer's response (a retried call's answered attempt; the failed ones stay requests with no tokens). The outer span
  // is the call as its caller saw it, start to end, as the conventions define an inference span; the inner one is nearer the
  // provider and can report what the outer leaves out (Goose's outer span has no field for cached input). So the request is the
  // outer's row, with each figure the inner reports in place of the outer's, and the inner adds nothing; a chain of them is
  // folded from its innermost span out, whatever order the export holds them in. Every other request inside a span is one of
  // its own, and the outer keeps its own figures when none inside it is the same request: a span that reports the sum of the
  // requests inside it counts beside them, as no figure says it is a sum. Only a parent in the same export is seen.
  const inside = new Map<Span, Span[]>();
  for (const s of all) {
    const parent = parentOf(s);
    if (s.kind === 'request' && parent?.kind === 'request' && sameRequest(s, parent)) inside.set(parent, [...(inside.get(parent) ?? []), s]);
  }
  const innerOf = new Map<Span, Span>();
  for (const [outer, kids] of inside) {
    const named = kids.filter((s) => responseOf(s) !== null && responseOf(s) === responseOf(outer));
    // Without a response id tying outer to one child, exclude failed tokenless retry attempts when checking for a single answered child.
    const answered = named.length === 0 && kids.length > 1 ? kids.filter((s) => !(s.failed && tokensOf(s.attrs) === null)) : kids;
    const inner = named.length === 1 ? named[0] : answered.length === 1 ? answered[0] : undefined;
    if (inner !== undefined) innerOf.set(outer, inner);
  }
  const folded = new Set<Span>();
  for (const top of innerOf.keys()) {
    const chain: [Span, Span][] = [];
    for (let outer = top, inner = innerOf.get(outer); inner !== undefined && !folded.has(outer); outer = inner, inner = innerOf.get(outer)) {
      folded.add(outer);
      chain.push([outer, inner]);
    }
    for (const [outer, inner] of chain.reverse()) {
      outer.attrs = mergeAttrs(outer.attrs, inner.attrs);
      steps.push(inner);
    }
  }
  for (const s of steps) s.kind = 'other';
  const apps = new Map<string, Source>();
  for (const { source, spans } of resources) for (const s of spans) if (s.kind !== null && !apps.has(s.trace)) apps.set(s.trace, source);
  const kept = new Map<string, { app: Source; spans: Span[] }>();
  for (const { source, spans } of resources) {
    for (const s of spans) {
      const app = traces.get(s.trace)?.source ?? apps.get(s.trace);
      if (app === undefined || (s.kind === null && !sameApp(app, source))) continue;
      const trace = kept.get(s.trace) ?? { app, spans: [] };
      kept.set(s.trace, trace);
      trace.spans.push(sameApp(app, source) ? s : { ...s, root: false });
    }
  }
  const groups = new Map<string, Group>();
  for (const [trace, { app, spans }] of kept) {
    const before = traces.get(trace)?.session;
    const id = before !== undefined && before !== trace ? before : (spans.map(namedBy).find((v) => v !== undefined) ?? trace);
    const key = `${app.provider}\u0000${app.machine.id}\u0000${id}`;
    const group = groups.get(key) ?? { source: app, id, spans: [], traces: new Set<string>() };
    groups.set(key, group);
    for (const s of spans) group.spans.push(s);
    group.traces.add(trace);
  }
  return { sessions: [...groups.values()].map((g) => sessionOf(g, ctx)), rejected };
}

/** A session's spans in one export, and the traces they are of. */
interface Group {
  source: Source;
  id: string;
  spans: Span[];
  traces: Set<string>;
}

/**
 * One session's report, observe-only like Pi's and Hermes's: running while a trace of it is open and idle between them, as Pi's
 * reporter is between runs (pi-reporter/src/index.ts, state), and ended by the server's silence rule. Its turns are its traces,
 * each made from its app's root span, or, from the first span of a trace with no row yet, a turn with no end yet. Each model
 * request span is a request row, and its tokens a request counted once by its trace and span id; each tool span a call row, ok or
 * failed, whose issue is keyed by its status's message, else its `error.type`. A trace that was a session of its own until a span
 * named this one brings its rows. The run of failed calls counts a call once however often it is sent, and ends with a turn, as
 * Claude Code's does (mod/claude-reporter/hooks/state.ts, mainTurnEnded); with the record off it is unknown (null), as Hermes's
 * reporter sends it, since no row tells a call sent again from a new one. What a span of this export does not say (the model, the
 * name) is the stored session's.
 */
function sessionOf({ source, id, spans, traces: own }: Group, { now, traces, stored, rows: rowsOf, known, quietMs, record }: TraceContext): TraceSession {
  const key = sessionKey(id, source.machine.id);
  const prev = stored(key);
  const absorbed = [...own].flatMap((t) => {
    const row = t === id ? undefined : stored(sessionKey(t, source.machine.id));
    return row?.provider === source.provider ? [row] : [];
  });
  const rows: TraceRow[] = absorbed.flatMap((a) => rowsOf(a.id));
  const had = new Set(rows.map((r) => r.id));
  const fresh = (rowId: string): boolean => !had.has(rowId) && !known(key, rowId);
  const wasOpen = (trace: string): boolean => traces.get(trace)?.open !== false;
  spans.sort((a, b) => a.t1 - b.t1);
  const turns = new Map<string, { root?: Span; t0: number }>();
  for (const s of spans) {
    const turn = turns.get(s.trace) ?? { t0: s.t0 };
    turns.set(s.trace, { root: s.root ? s : turn.root, t0: Math.min(turn.t0, s.t0) });
  }
  for (const [trace, { root, t0 }] of turns) {
    if (root) rows.push({ id: trace, kind: 'turn', agentId: null, t0: root.t0, t1: root.t1, end: root.failed ? 'error' : 'answer' });
    else if (fresh(trace)) rows.push({ id: trace, kind: 'turn', agentId: null, t0, t1: null, end: null });
  }
  const requests: TraceSession['requests'] = [];
  let name: string | null = null;
  let failures = absorbed.reduce((n, a) => n + (a.tool_failures ?? 0), prev?.tool_failures ?? 0);
  let [first, last] = [Infinity, prev?.last_activity_at ?? 0];
  for (const s of spans) {
    [first, last] = [Math.min(first, s.t0), Math.max(last, s.t1)];
    name = text(s.attrs, 'gen_ai.agent.name', LIMITS.name) ?? name;
    if (s.kind === 'request') {
      const [m, tokens, level] = [modelOf(s.attrs), tokensOf(s.attrs), text(s.attrs, 'gen_ai.request.reasoning.level')];
      const stop = finishReasonOf(s.attrs.get('gen_ai.response.finish_reasons'));
      rows.push({ id: s.id, kind: 'request', agentId: null, t0: s.t0, t1: s.t1, model: m, effort: level, tokens, stop });
      const tier = tokens && tokens.input + tokens.cacheRead + tokens.cacheWrite > longLine(m ?? '') ? 'long' : 'std';
      if (tokens) requests.push({ requestId: `${s.trace}${s.id}`, agentId: null, t: Math.min(s.t1, now), usage: { model: m ?? 'unknown', tier, tokens } });
    } else if (s.kind === 'tool') {
      const tool = text(s.attrs, 'gen_ai.tool.name') ?? s.name;
      const issue = s.failed ? errorKey(tool, s.why ?? text(s.attrs, 'error.type') ?? '', false) : null;
      const input = str(s.attrs.get('gen_ai.tool.call.arguments'), Number.MAX_SAFE_INTEGER) ?? '';
      const errorHash = issue === null ? null : createHash('sha256').update(issue).digest('hex');
      if (fresh(s.id)) failures = s.failed ? failures + 1 : 0;
      had.add(s.id);
      rows.push({ id: s.id, kind: 'tool', agentId: null, t0: s.t0, t1: s.t1, tool, outcome: s.failed ? 'failed' : 'ok', exit: null, callHash: callHash(tool, input), errorHash });
    }
    if (s.root && wasOpen(s.trace)) failures = 0;
  }
  const states = [...turns].map(([t, { root }]): [string, TraceState] => [t, { source, session: id, open: !root && wasOpen(t), at: now }]);
  const open = states.some(([, st]) => st.open) || [...traces].some(([t, st]) => st.open && !own.has(t) && st.session === id && sameApp(st.source, source) && now - st.at < quietMs);
  let [model, effort] = [prev?.model ?? null, null as string | null];
  for (const r of rows) {
    first = Math.min(first, r.t0);
    if (r.kind === 'request') [model, effort] = [r.model ?? model, r.effort ?? effort];
  }
  const report: Report = {
    v: 1,
    sentAt: now,
    provider: source.provider,
    reporter: { name: reporterOf(source.provider), version: serverVersion(), engineVersion: source.version, hostSurface: null },
    machine: source.machine,
    session: {
      id, name: name ?? prev?.name ?? source.service ?? source.provider, status: open ? 'running' : 'waiting', waitReason: open ? null : 'idle', waitNote: null,
      endReason: null, resumeId: null, startedAt: first, cwd: '', projectRoot: null, repoName: null, git: null, model, effort, context: { tokens: null, window: null, percent: null },
      costUsd: null, rateLimits: [], blowouts: null, toolFailures: !record ? null : open ? failures : 0, plan: null, loop: null, files: null, attached: null,
      respond: { level: 'off', accepts: [], limits: ['observe-only'] }, lastActivityAt: Math.min(last, now), toolOpen: false,
    },
    agents: [],
    events: [],
    rows,
  };
  return { report, requests, spans: spans.length, traces: states, absorbed: absorbed.map((a) => a.id) };
}
