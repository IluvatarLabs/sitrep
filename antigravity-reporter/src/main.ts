// antigravity-reporter: the one long-running process per machine that reports Antigravity sessions to the SITREP server,
// observe-only. It tails the hook spool (`~/.sitrep/antigravity-hooks.jsonl`), tails each conversation's append-only brain
// transcript (`transcript_full.jsonl` / `transcript.jsonl`), reads `conversation_summaries.db` read-only for metadata, and
// posts snapshots with codex-reporter's transport, machine identity, redaction, git poll and saved state (imported, not copied).
//
// Configuration comes from the shared env file (`~/.sitrep/codex-reporter.env` or working dir `.env`, via codex-reporter/src/config.ts):
//   CODEX_REPORTER_SERVER_URL     the dashboard server (default http://127.0.0.1:7487)
//   CODEX_REPORTER_TOKEN          the admin secret, sent as X-Sitrep-Token
//   CODEX_REPORTER_CAPTURE        off | trace | full (default trace)
//   CODEX_REPORTER_ACTIVITY_FEED  on unless "off", "false" or "0"
//   SITREP_ANTIGRAVITY_SPOOL      optional spool path override (default ~/.sitrep/antigravity-hooks.jsonl)
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { MachineInfo } from '../../server/src/fleet/protocol.js';
import { capture, env, serverUrl, token } from '../../codex-reporter/src/config.js';
import { pollRepo } from '../../codex-reporter/src/git.js';
import { readMachine } from '../../codex-reporter/src/machine.js';
import { loadSaved } from '../../codex-reporter/src/saved.js';
import { JsonlTail } from '../../codex-reporter/src/spool.js';
import { Transport } from '../../codex-reporter/src/transport.js';
import { DONE_STOP_MS, Fleet, NAME, type HookRecord, type RootSession } from './fleet.js';
import { SummaryStore } from './summaries.js';
// This package's manifest: the build copies it beside dist/antigravity-reporter/src/, so the same import finds it there.
import manifest from '../package.json' with { type: 'json' };

export const VERSION = manifest.version;
const TICK_MS = 1000;
const HEARTBEAT_MS = 5000;
const GIT_POLL_MS = 10_000;
const SPOOL_BUDGET = 4 * 1024 * 1024;
const TRANSCRIPT_BUDGET = 16 * 1024 * 1024;

/** Each line with its UTC time, as codex-reporter's. */
const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);

const activityFeed = !['off', 'false', '0'].includes(env('CODEX_REPORTER_ACTIVITY_FEED').toLowerCase());
const dataDir = path.join(os.homedir(), '.sitrep');
const spoolPath = env('SITREP_ANTIGRAVITY_SPOOL') ? path.resolve(env('SITREP_ANTIGRAVITY_SPOOL')) : path.join(dataDir, 'antigravity-hooks.jsonl');
const statePath = path.join(dataDir, 'antigravity-reporter-state.json');

const saved = loadSaved(statePath, log, NAME);
const summaries = new SummaryStore(log);
const fleet = new Fleet(summaries, activityFeed);
const spool = new JsonlTail(spoolPath, `${spoolPath}.1`);

interface Reported {
  transport: Transport;
  sent: string | null;
  doneSent: boolean;
}

const reported = new Map<string, Reported>();
let machine: MachineInfo;

// ---- hook spool parsing ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const idOf = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(v) ? v : undefined);
const absPath = (v: unknown): string | undefined => (typeof v === 'string' && path.isAbsolute(v) && v.length <= 1024 ? v : undefined);
const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined);

function parseHookLine(line: string): HookRecord | null {
  let o: Obj;
  try {
    o = JSON.parse(line) as Obj;
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  if (typeof o.t !== 'number' || !Number.isFinite(o.t) || typeof o.ev !== 'string') return null;
  const cid = idOf(o.cid);
  if (!cid) return null;

  const plan = Array.isArray(o.plan)
    ? (o.plan as unknown[]).slice(0, 100).flatMap((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const s = item as Obj;
        const title = str(s.title, 240);
        const status = str(s.status, 30) ?? 'pending';
        return title ? [{ title, status }] : [];
      })
    : undefined;

  let spawn: HookRecord['spawn'];
  if (o.spawn && typeof o.spawn === 'object' && !Array.isArray(o.spawn)) {
    const sp = o.spawn as Obj;
    spawn = {
      role: str(sp.role, 120),
      typeName: str(sp.typeName, 120),
      model: str(sp.model, 120),
      prompt: str(sp.prompt, 400),
    };
  }

  return {
    t: o.t,
    ev: o.ev.slice(0, 40),
    cid,
    rootCid: idOf(o.rootCid),
    cwd: absPath(o.cwd),
    tp: absPath(o.tp),
    appDir: absPath(o.appDir),
    ver: str(o.ver, 80),
    m: str(o.m, 120),
    prompt: str(o.prompt, 240),
    inv: int(o.inv),
    steps: int(o.steps),
    stepIdx: int(o.stepIdx),
    tool: str(o.tool, 120),
    tuid: str(o.tuid, 200),
    sum: str(o.sum, 300),
    callHash: typeof o.callHash === 'string' && /^[0-9a-f]{8}$/.test(o.callHash) ? o.callHash : undefined,
    cmd: str(o.cmd, 20_000),
    cmdCut: o.cmdCut === true ? true : undefined,
    filePath: absPath(o.filePath),
    plan: plan?.length ? plan : undefined,
    spawn,
    ask: str(o.ask, 160),
    err: str(o.err, 400),
    errHash: typeof o.errHash === 'string' && /^[0-9a-f]{64}$/.test(o.errHash) ? o.errHash : undefined,
    execNum: int(o.execNum),
    reason: str(o.reason, 60),
    fullyIdle: typeof o.fullyIdle === 'boolean' ? o.fullyIdle : undefined,
    cont: typeof o.cont === 'boolean' ? o.cont : undefined,
  };
}

const lineKey = (line: string): string => `h${createHash('sha1').update(line).digest('hex').slice(0, 12)}`;

// ---- git poll & reporting -------------------------------------------------------------------------

async function pollGit(root: RootSession): Promise<void> {
  const cwd = fleet.convs.get(root.id)?.cwd;
  if (!cwd) return;
  await pollRepo(root, cwd, { saved, id: root.id }).catch((err: Error) => log(`${NAME}: git in ${cwd}: ${err.message}`));
}

async function send(root: RootSession, now: number): Promise<void> {
  if (!root.reportable) return;
  // Stop reporting 15 s after `done` once the final report is sent (or no pending events/rows remain).
  // Keep in-memory state until syncMetadata evicts it past LIVE_WINDOW_MS so a resumed pause keeps subagents and transcript offsets.
  if (root.doneAt !== null && now - root.doneAt >= DONE_STOP_MS) {
    const existing = reported.get(root.id);
    if (!existing || (existing.doneSent && !existing.transport.queue.length && !existing.transport.rowsPending()) || now - root.doneAt >= DONE_STOP_MS * 4) {
      reported.delete(root.id);
      root.reportable = false;
      return;
    }
  }

  let r = reported.get(root.id);
  if (!r) {
    r = { transport: new Transport(serverUrl, token, HEARTBEAT_MS, log, NAME, root.id), sent: null, doneSent: false };
    reported.set(root.id, r);
  }
  const tr = r.transport;
  tr.push(fleet.drainEvents(root));
  tr.pushRows(fleet.drainRows(root));

  const rootConv = fleet.convs.get(root.id);
  if (rootConv?.cwd && root.placeCwd !== rootConv.cwd) void pollGit(root);

  const report = fleet.buildReport(root, machine, VERSION, now);
  if (!report) return;

  const final = report.session.status === 'done';
  const body = JSON.stringify({ ...report, sentAt: 0, events: [] });
  const changed = body !== r.sent;

  if (final && r.doneSent && !changed && !tr.queue.length && !tr.rowsPending()) return;
  if (!tr.ready(now, changed)) return;

  const outcome = await tr.send((events) => ({ ...report, events }), now);
  if (outcome === 'later') return;
  r.sent = body;
  r.doneSent = final;
  if (outcome === 'ok') {
    fleet.setWatched(root, tr.watch);
    fleet.markFullTextsSent(report);
  }
}

function tick(): void {
  const now = Date.now();
  // Refresh summary metadata first so newly observed hooks immediately see parent/root links.
  fleet.summaries.refresh(now);
  // Drain up to 4 chunks (16 MB, covering both a rotated `.1` and live 5 MB spool) before reading transcripts or sending.
  for (let pass = 0; pass < 4; pass++) {
    const lines = spool.read(SPOOL_BUDGET);
    for (const line of lines) {
      const rec = parseHookLine(line.text);
      if (rec) fleet.applyHook(rec, lineKey(line.text));
    }
    if (spool.caughtUp()) break;
  }
  if (!spool.caughtUp()) return;
  const forgotten = fleet.syncMetadata(now);
  let savedDirty = false;
  for (const id of forgotten) {
    if (saved.gitBases[id]) {
      delete saved.gitBases[id];
      savedDirty = true;
    }
  }
  if (savedDirty) saved.save();
  for (const id of [...reported.keys()]) {
    if (!fleet.roots.has(id)) reported.delete(id);
  }
  fleet.drainTranscripts(TRANSCRIPT_BUDGET);
  for (const root of [...fleet.roots.values()]) {
    void send(root, now).catch((err: Error) => log(`${NAME}: report: ${err.message}`));
  }
}

async function main(): Promise<void> {
  try {
    machine = await readMachine();
  } catch (err) {
    log(`${NAME}: stopping: this machine's id cannot be read: ${(err as Error).message}`);
    process.exit(1);
  }
  log(`${NAME} ${VERSION}: reporting ${spoolPath} to ${serverUrl} as ${machine.name}, observe-only, activity feed ${activityFeed ? 'on' : 'off'}, capture ${capture}`);
  if (!token) log(`${NAME}: CODEX_REPORTER_TOKEN is not set; the server will refuse reports if it has an admin secret`);
  tick();
  setInterval(tick, TICK_MS);
  setInterval(() => {
    for (const root of fleet.roots.values()) {
      if (root.reportable && root.doneAt === null) void pollGit(root);
    }
  }, GIT_POLL_MS);
  const stop = () => process.exit(0);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
