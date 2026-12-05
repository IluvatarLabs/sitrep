// What antigravity-reporter reads of Antigravity's own store, `~/.gemini/antigravity-cli`, and how: every file opened read-only,
// none written, moved or removed; each database for one pass at a time, and in WAL mode, as Antigravity keeps them, a reader
// never blocks the writer. One thing SQLite does for any reader: opening a database whose `-wal` and `-shm` files are not there
// (Antigravity removes them at times) creates them, an empty `-wal` and a 32 KB `-shm`, and they stay after the reader closes it.
// An immutable open would create nothing, but it ignores the WAL, which holds every write agy has not yet moved into the
// database, so it would read an old state. What follows is what `agy` 1.5.24 was seen to write, on macOS and Linux.
//   brain/<id>/.system_generated/logs/transcript_full.jsonl  each conversation's appended record: prompts, model responses
//                                                            with their model, tokens and calls, compactions
//   conversations/<id>.db                                    its steps with their live status, the end of each execution
//                                                            of the agent loop, each step's times and each call
//   conversation_summaries.db                                each conversation's parent, agent name, workspace and title;
//                                                            never its state, which goes backwards
// and which conversations a running `agy` holds open: the folder `brain/<id>` of each, which `agy` watches for as long as it has
// the conversation open; on macOS that is a handle on the folder, on Linux an inotify watch on it.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

/** Where `agy`, headless or `agy acp`, keeps its conversations: `$HOME/.gemini/antigravity-cli`. */
export const APP = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---- the protobuf wire format, for the few fields read ---------------------------------------------------------------------

type Field = bigint | Uint8Array;

/**
 * A message's fields by number, in order: a varint as a bigint, a length-delimited field as its bytes. Null when not a message;
 * with `cut`, the bytes are a message's first part, and the fields wholly in it are given.
 */
function message(buf: unknown, cut = false): Map<number, Field[]> | null {
  if (!(buf instanceof Uint8Array)) return null;
  const out = new Map<number, Field[]>();
  const short = () => (cut ? out : null);
  let i = 0;
  const varint = (): bigint | null => {
    let v = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const c = buf[i++];
      if (c === undefined) return null;
      v |= BigInt(c & 0x7f) << shift;
      if (c < 0x80) return v;
    }
    return null;
  };
  while (i < buf.length) {
    const key = varint();
    if (key === null) return short();
    const wire = Number(key & 7n);
    let value: Field;
    if (wire === 0) {
      const v = varint();
      if (v === null) return short();
      value = v;
    } else if (wire === 2) {
      const n = varint();
      if (n === null || i + Number(n) > buf.length) return short();
      value = buf.subarray(i, (i += Number(n)));
    } else if (wire === 1 || wire === 5) {
      i += wire === 1 ? 8 : 4;
      if (i > buf.length) return short();
      continue;
    } else return null;
    const f = Number(key >> 3n);
    out.set(f, [...(out.get(f) ?? []), value]);
  }
  return i === buf.length ? out : null;
}

/** The first field at `path`, each step a field number and every one but the last a message; undefined when any is missing. */
function at(buf: unknown, ...path: number[]): Field | undefined {
  let v: Field | undefined;
  let m = message(buf);
  for (const f of path) {
    v = m?.get(f)?.[0];
    if (v === undefined) return undefined;
    m = message(v);
  }
  return v;
}

const int = (v: Field | undefined): number | null => (typeof v === 'bigint' ? Number(BigInt.asIntN(64, v)) : null);
const text = (v: Field | undefined): string | null => (v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : null);
/** A `google.protobuf.Timestamp` message, in epoch ms. */
function time(ts: Field | undefined): number | null {
  const s = int(at(ts, 1));
  return s === null || s <= 0 ? null : s * 1000 + Math.floor((int(at(ts, 2)) ?? 0) / 1e6);
}
/** The timestamp in field `f`. */
const stamp = (buf: unknown, f: number): number | null => time(at(buf, f));

// ---- one conversation's database -----------------------------------------------------------------------------------------------

/**
 * A step: its index, type (14 prompt, 15 model response, 17 error message, 23 compaction, 101 system message, 132 tool), status,
 * and its created time (metadata field 1), as epoch ms and as the bytes that tell a rewound step from the one it replaced at its
 * index (a prompt sent again after `/rewind` takes the index of the step it went back to).
 */
export interface Step {
  idx: number;
  type: number;
  status: number;
  born: string;
  t: number | null;
}
export const PROMPT = 14;
export const TOOL = 132;
export const ERROR_MESSAGE = 17;
/** What `agy` 1.5.24 writes, in every store seen: anything else is logged as not known. */
export const KNOWN_TYPES: ReadonlySet<number> = new Set([PROMPT, 15, ERROR_MESSAGE, 23, 101, TOOL]);
export const KNOWN_STATUSES: ReadonlySet<number> = new Set([1, 2, 3, 5, 6, 7, 8, 9]);
export const KNOWN_REASONS: ReadonlySet<number> = new Set([1, 2, 4, 9]);
const KNOWN_LINES: ReadonlySet<unknown> = new Set(['USER_INPUT', 'PLANNER_RESPONSE', 'CHECKPOINT', 'GENERIC', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE']);
/** Statuses: 1 pending, 2 running, 3 done, 6 cancelled, 7 error, 8 generating, 9 waiting on the person; 5 ends too. */
export const RUNNING = 2;
export const DONE = 3;
export const CANCELLED = 6;
export const ERROR = 7;
export const WAITING = 9;
export const ACTIVE: ReadonlySet<number> = new Set([1, RUNNING, 8, WAITING]);
/** Antigravity's notice before a result too long to keep whole, its whole text left in a file the notice names. */
export const TRUNCATED = /^The tool's output was truncated due to being too long\.[^\n]*\n\nHere is a preview with the middle of the output truncated:\n/;

/** An ended execution of the agent loop: why it ended (4 answered, 2 user cancelled, 1 error, 9 compaction), its last step. */
export interface Execution {
  idx: number;
  reason: number;
  last: number;
}

/**
 * A tool step's call (id, tool, input as JSON), its times, a pre-tool hook's decision on it (`deny`, or null when none decided),
 * and with its payload read, a command's exit code, a subagent call's child conversation, and the result or error.
 */
export interface ToolDetail {
  callId: string;
  tool: string;
  input: string;
  t0: number | null;
  t1: number | null;
  decision: string | null;
  exit: number | null;
  child: string | null;
  error: string | null;
  output: string | null;
}

const dbFile = (id: string) => path.join(APP, 'conversations', `${id}.db`);

/** What changes with every write to a file and its WAL: their sizes and times. */
function fileStamp(file: string): string {
  return [file, `${file}-wal`].map((f) => safe(() => fs.statSync(f)) ?? null).map((st) => (st ? `${String(st.size)}:${String(st.mtimeMs)}` : '-')).join(';');
}
export const dbStamp = (id: string) => fileStamp(dbFile(id));

export function safe<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** One conversation's database, opened read-only when first read and closed by the caller after its pass. */
export class Db {
  private db: DatabaseSync | null = null;
  constructor(private readonly id: string) {}

  private get open(): DatabaseSync {
    return (this.db ??= new DatabaseSync(dbFile(this.id), { readOnly: true, timeout: 2000 }));
  }

  /**
   * Every step's index, type, status and birth, every ended execution (1 the reason, 3 the last step), and how many execution
   * rows have no reason, which every row seen has. An execution row is some 21 KB, its two fields first: each is read
   * as its first 256 bytes, the fields wholly in them taken.
   */
  steps(): { steps: Step[]; execs: Execution[]; unparsed: number } {
    const rows = this.open.prepare('SELECT idx, step_type AS type, status, substr(metadata, 1, 32) AS head FROM steps ORDER BY idx').all() as unknown as (Omit<Step, 'born' | 't'> & { head: Uint8Array })[];
    // The created time is metadata's field 1, a message of its own, whole in the first 32 bytes.
    const steps = rows.map(({ head, ...x }) => ({ ...x, born: Buffer.from(head.subarray(0, 16)).toString('hex'), t: time(message(head, true)?.get(1)?.[0]) }));
    const heads = this.open.prepare('SELECT idx, substr(data, 1, 256) AS head FROM executor_metadata ORDER BY idx').all() as unknown as { idx: number; head: Uint8Array }[];
    const all = heads.map((r) => {
      const m = message(r.head, true);
      return { idx: r.idx, reason: int(m?.get(1)?.[0]) ?? 0, last: int(m?.get(3)?.[0]) ?? 0 };
    });
    const execs = all.filter((e) => e.reason > 0);
    return { steps, execs, unparsed: all.length - execs.length };
  }

  /**
   * A step's created (metadata field 1) and completed (8) times; a tool step's call (field 4: id, tool, input), its start (6), a
   * pre-tool hook's decision (34.4, with its reason in 34.5); with `payload`, a command's exit code
   * (`exa.cortex.core.tools.RunCommand` field 1, absent for 0 and for a background command, so then the result's own fixed line),
   * a subagent call's child (`InvokeSubagent` field 2.1), the result text (step_payload 140.2.1) and the error (error_details field 2).
   */
  step(idx: number, payload: boolean): { created: number | null; completed: number | null; tool: ToolDetail | null } | null {
    const row = this.open.prepare(`SELECT metadata${payload ? ', step_payload, error_details' : ''} FROM steps WHERE idx = ?`).get(idx) as Record<string, Uint8Array | null> | undefined;
    if (!row) return null;
    const m = row.metadata;
    const created = stamp(m, 1);
    const completed = stamp(m, 8);
    const callId = text(at(m, 4, 1));
    const tool = text(at(m, 4, 2));
    if (!callId || !tool) return { created, completed, tool: null };
    const any = at(row.step_payload, 140, 2, 6);
    const type = payload ? (text(at(any, 1)) ?? '') : '';
    const command = type.endsWith('.RunCommand') && message(at(any, 2)) !== null;
    const output = payload ? text(at(row.step_payload, 140, 2, 1)) : null;
    // A command's result opens with its exit code, after a background command's run time, and a long one's preview as the
    // result would, after Antigravity's notice.
    const said = output !== null ? /^(?:Duration: [^\n]*\n)?Command exited with code (-?\d+)\./.exec(output.replace(TRUNCATED, '')) : null;
    return {
      created,
      completed,
      tool: {
        callId,
        tool,
        input: text(at(m, 4, 3)) ?? '',
        t0: stamp(m, 6) ?? created,
        t1: completed,
        decision: text(at(m, 34, 4)),
        exit: command ? (int(at(at(any, 2), 1)) ?? (said ? Number(said[1]) : null)) : null,
        child: type.endsWith('.InvokeSubagent') ? text(at(any, 2, 2, 1)) : null,
        error: payload ? text(at(row.error_details, 2)) : null,
        output,
      },
    };
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}

// ---- the transcript ------------------------------------------------------------------------------------------------------------

/** A transcript line the record is made of, keyed by its byte offset in the file, so a rewound step's line is a line of its own. */
export type Entry = { at: number; step: number; created: number | null; content: string } & (
  | { kind: 'prompt' }
  | { kind: 'response' | 'compaction'; model: string | null; tokens: { input: number; cacheRead: number; output: number } | null; calls: { name: string; args: Record<string, unknown> }[]; thinking: string }
);

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** A line as the record reads it; null for a line it does not use, and a string, what is wrong, for one it cannot read. */
export function entry(line: string, offset: number): Entry | string | null {
  const o = safe(() => JSON.parse(line) as Record<string, unknown>);
  if (!o || typeof o !== 'object' || typeof o.step_index !== 'number') return 'a line that does not parse';
  if (!KNOWN_LINES.has(o.type)) return `a line of an unknown type ${JSON.stringify(o.type)?.slice(0, 40) ?? 'none'}`;
  const created = typeof o.created_at === 'string' ? Date.parse(o.created_at) : NaN;
  const base = { at: offset, step: o.step_index, created: Number.isFinite(created) ? created : null, content: typeof o.content === 'string' ? o.content : '' };
  if (o.type === 'USER_INPUT') {
    const m = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(base.content);
    return { ...base, kind: 'prompt', content: m ? m[1]! : base.content };
  }
  if (o.type !== 'PLANNER_RESPONSE' && o.type !== 'CHECKPOINT') return null;
  const tokens = { input: count(o.input_tokens), cacheRead: count(o.cache_read_tokens), output: count(o.output_tokens) };
  const calls = (Array.isArray(o.tool_calls) ? (o.tool_calls as unknown[]) : []).flatMap((c) => {
    const call = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
    const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {};
    return typeof call.name === 'string' && call.name ? [{ name: call.name, args }] : [];
  });
  return {
    ...base,
    kind: o.type === 'CHECKPOINT' ? 'compaction' : 'response',
    model: typeof o.model === 'string' && o.model ? o.model : null,
    tokens: tokens.input + tokens.cacheRead + tokens.output > 0 ? tokens : null,
    calls,
    thinking: typeof o.thinking === 'string' ? o.thinking : '',
  };
}

/** A conversation's transcript, read on from where the last read stopped (codex-reporter's JsonlTail). */
export const transcriptFile = (id: string) => path.join(APP, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');

// ---- the summaries database -----------------------------------------------------------------------------------------------------

/** What a conversation's summary row says that does not change once written, and its title. */
export interface Summary {
  parent: string | null;
  agent: string | null;
  cwd: string | null;
  title: string | null;
}

let summaryStamp = '';
let summaries = new Map<string, Summary>();

/**
 * The summary rows by conversation id, read again only when the database or its WAL changed; none before `agy` first ran. Throws
 * when it is there and cannot be read.
 */
export function readSummaries(): Map<string, Summary> {
  const file = path.join(APP, 'conversation_summaries.db');
  const s = fileStamp(file);
  if (s === summaryStamp) return summaries;
  if (!fs.existsSync(file)) return (summaries = new Map());
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  try {
    const rows = db.prepare('SELECT conversation_id AS id, parent_conversation_id AS parent, agent_name AS agent, workspace_uris AS ws, title FROM conversation_summaries').all();
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    summaries = new Map(
      rows.flatMap((r) => {
        if (typeof r.id !== 'string' || !ID.test(r.id)) return [];
        const uris = safe(() => JSON.parse(String(r.ws)) as unknown);
        const first = Array.isArray(uris) ? uris.find((u): u is string => typeof u === 'string' && u.startsWith('file://')) : undefined;
        const parent = str(r.parent);
        return [[r.id, { parent: parent !== r.id ? parent : null, agent: str(r.agent), cwd: first ? safe(() => fileURLToPath(first)) : null, title: str(r.title) }]];
      }),
    );
    summaryStamp = s;
    return summaries;
  } finally {
    db.close();
  }
}

// ---- the conversations a running agy holds open ------------------------------------------------------------------------------

/**
 * What holds a conversation open: the process, when it started (to the second; null when `ps` could not say), where it runs
 * (`acp` for `agy acp`, `headless` for `agy -p` and its aliases, else `terminal`), and when the scan that found it began.
 */
export interface Holder {
  pid: number;
  started: number | null;
  surface: string;
  seen: number;
}

const run = (file: string, args: string[]) =>
  new Promise<{ out: string; code: number | string | null }>((resolve) =>
    execFile(file, args, { timeout: 5000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => resolve({ out: stdout ?? '', code: err ? ((err as NodeJS.ErrnoException).code ?? 'error') : 0 })),
  );
const processes = new Map<number, { started: number | null; surface: string }>();

/**
 * The conversations each running `agy` holds open, by the folder `brain/<id>` it watches: on macOS by `lsof`, which lists the
 * handle `agy` keeps on the folder; on Linux from `/proc`, by each `agy` process's inotify watches, matched to the folders by
 * device and inode. Throws when they cannot be read now (lsof's exit 1 with no output is no process holding anything; on Linux
 * a process gone, exiting/zombie, another user's, or an individual transient EACCES while another `agy` process remains
 * readable is passed over).
 */
export async function readHeld(): Promise<Map<string, Holder>> {
  const held = new Map<string, Holder>();
  const seen = Date.now();
  const add = async (id: string, pid: number) => {
    if (!held.has(id)) held.set(id, { pid, seen, ...(processes.get(pid) ?? (await processOf(pid))) });
  };
  if (process.platform === 'linux') for (const [id, pid] of watched()) await add(id, pid);
  else {
    const { out, code } = await run('lsof', ['-w', '-n', '-P', '-l', '-b', '-F', 'pn', '-c', 'agy']);
    if (code !== 0 && !(code === 1 && out === '')) throw new Error(`lsof: ${String(code)}`);
    const brain = `n${safe(() => fs.realpathSync(APP)) ?? APP}/brain/`;
    let pid = 0;
    for (const line of out.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith(brain) && ID.test(line.slice(brain.length))) await add(line.slice(brain.length), pid);
    }
  }
  const live = new Set([...held.values()].map((h) => h.pid));
  for (const p of processes.keys()) if (!live.has(p)) processes.delete(p);
  return held;
}

/**
 * Linux: each `brain/<id>` folder an `agy` process has an inotify watch on, with that process. A watch names its folder by inode
 * and by the device number of the file system's superblock (`sdev`, the kernel's `major << 20 | minor`), which `/proc/self/mountinfo`
 * gives for the store's mount; `stat` would not, where a btrfs subvolume reports a device of its own.
 */
function watched(): [string, number][] {
  const brain = path.join(APP, 'brain');
  if (!fs.existsSync(brain)) return [];
  const real = fs.realpathSync(brain);
  let point = '';
  let dev: string | null = null;
  for (const line of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
    const f = line.split(' ');
    const at = (f[4] ?? '').replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
    const [major, minor] = (f[2] ?? '').split(':').map(Number);
    if (major === undefined || minor === undefined || !(real === at || real.startsWith(at.endsWith('/') ? at : `${at}/`)) || at.length < point.length) continue;
    point = at;
    dev = (major * 2 ** 20 + minor).toString(16);
  }
  if (dev === null) throw new Error(`no mount for ${real} in /proc/self/mountinfo`);
  const ids = new Map<string, string>();
  for (const id of fs.readdirSync(brain)) {
    const st = ID.test(id) ? safe(() => fs.statSync(path.join(brain, id), { bigint: true })) : null;
    if (st) ids.set(st.ino.toString(16), id);
  }
  const out: [string, number][] = [];
  const myUid = process.getuid?.();
  let readableAgy = 0;
  let blocked: { pid: string; code: string } | null = null;
  for (const p of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(p) || safe(() => fs.readFileSync(`/proc/${p}/comm`, 'utf8').trim()) !== 'agy') continue;
    let fds: string[];
    try {
      fds = fs.readdirSync(`/proc/${p}/fd`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      // A process gone since the list or another user's is passed over.
      if (safe(() => fs.statSync(`/proc/${p}`).uid) !== myUid) continue;
      if (code === 'EACCES') {
        // An exiting or zombie agy process is passed over; a live one is recorded and skipped only when another agy PID is readable.
        let state = '';
        try {
          const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
          const close = stat.lastIndexOf(')');
          state = close >= 0 ? (stat[close + 2] ?? '') : '';
        } catch (statErr) {
          const statCode = (statErr as NodeJS.ErrnoException).code;
          if (statCode === 'ENOENT' || statCode === 'ESRCH') continue;
        }
        if (state === 'Z' || state === 'X' || state === 'x') continue;
        blocked ??= { pid: p, code };
        continue;
      }
      throw new Error(`/proc/${p}/fd: ${code}`);
    }
    readableAgy++;
    for (const fd of fds) {
      if (safe(() => fs.readlinkSync(`/proc/${p}/fd/${fd}`)) !== 'anon_inode:inotify') continue;
      for (const m of (safe(() => fs.readFileSync(`/proc/${p}/fdinfo/${fd}`, 'utf8')) ?? '').matchAll(/^inotify wd:\S+ ino:([0-9a-f]+) sdev:([0-9a-f]+)/gm)) {
        const id = m[2] === dev ? ids.get(m[1]!) : undefined;
        if (id) out.push([id, Number(p)]);
      }
    }
  }
  if (blocked && readableAgy === 0) {
    throw new Error(`/proc/${blocked.pid}/fd: ${blocked.code}`);
  }
  return out;
}

/**
 * A process as `ps` gives it: when it started, from its elapsed time (`[[dd-]hh:]mm:ss`, whole seconds, the same on macOS and
 * Linux), taken a second early so it is never after the true start; and where it runs, by its own command line: `agy acp …` →
 * `acp`, a `-p`/`--print`/`--prompt` run → `headless`, else `terminal`. Kept for the process's life once its start is known;
 * asked again on the next scan while it is not.
 */
async function processOf(pid: number): Promise<{ started: number | null; surface: string }> {
  const [etime = '', , ...args] = (await run('ps', ['-o', 'etime=', '-o', 'args=', '-p', String(pid)])).out.trim().split(/\s+/);
  const [days, clock] = etime.includes('-') ? etime.split('-') : ['0', etime];
  const parts = (clock ?? '').split(':').map(Number);
  const secs = parts.reduce((t, n) => t * 60 + n, 0) + Number(days) * 86400;
  const started = parts.length >= 2 && Number.isFinite(secs) ? Math.floor((Date.now() - secs * 1000) / 1000) * 1000 - 1000 : null;
  const surface = args[0] === 'acp' ? 'acp' : args.some((a) => /^(-p|--print|--prompt)(=|$)/.test(a)) ? 'headless' : 'terminal';
  const p = { started, surface };
  if (started !== null) processes.set(pid, p);
  return p;
}
