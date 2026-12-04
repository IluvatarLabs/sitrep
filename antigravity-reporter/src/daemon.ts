// Long-running daemon loop for antigravity-reporter: polls Antigravity's local SQLite DB + cached transcripts/subagents
// every second, posts changed snapshots and 5 s heartbeats through codex-reporter's Transport, polls git every 10 s,
// and cleanly sends final `done` reports when sessions go inactive or are killed. Observe-only: never answers or modifies
// Antigravity files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MachineInfo, Report } from '../../server/src/fleet/protocol.js';
import { pollRepo, type GitHeld } from '../../codex-reporter/src/git.js';
import { readMachine } from '../../codex-reporter/src/machine.js';
import { LIVE_WINDOW_MS } from '../../codex-reporter/src/mapping.js';
import type { QueuedRow } from '../../codex-reporter/src/report.js';
import { loadSaved, type Saved } from '../../codex-reporter/src/saved.js';
import { Transport } from '../../codex-reporter/src/transport.js';
import type { AntigravityConfig } from './config.js';
import { mapSession, REPORTER_NAME } from './mapping.js';
import { AntigravityReader, detectAgyVersion, type SessionSnapshot } from './reader.js';
import manifest from '../package.json' with { type: 'json' };

export const VERSION = manifest.version;

const TICK_MS = 1000;
const HEARTBEAT_MS = 5000;
const GIT_POLL_MS = 10_000;
/** Upper bounds for per-session dedupe caches; older entries drop out of the tail window once exceeded. */
const MAX_QUEUED_EVENTS = 2_000;
const MAX_QUEUED_ROWS = 10_000;

interface ReportedSession {
  transport: Transport;
  /** Last accepted report body without `sentAt` and `events`, to avoid redundant posts between heartbeats. */
  sent: string | null;
  /** Event ids already handed to transport (bounded to MAX_QUEUED_EVENTS). */
  queuedEvents: Set<string>;
  /** Row id -> serialized fingerprint of rows already queued (bounded to MAX_QUEUED_ROWS), so updated rows are re-queued once. */
  queuedRows: Map<string, string>;
  /** Earliest timestamp for queueing historical rows on first observation of a session. */
  rowWindowSince: number;
  /** Git state polled periodically for this session's cwd. */
  git: GitHeld;
  lastCwd: string;
}

const emptyGit = (): GitHeld => ({
  placeCwd: null,
  projectRoot: null,
  repoName: null,
  git: null,
  files: null,
  gitBase: null,
});

function rowSignature(row: QueuedRow): string {
  const { raw, ...rest } = row;
  return `${JSON.stringify(rest)}:${raw ? Object.keys(raw).sort().join(',') : ''}`;
}

export class AntigravityDaemon {
  private readonly reader: AntigravityReader;
  private readonly reported = new Map<string, ReportedSession>();
  /** Sessions kept in the read set until their final `done` report and pending rows are accepted by the server. */
  private readonly followed = new Set<string>();
  private readonly saved: Saved;
  private machine!: MachineInfo;
  private engineVersion: string | null = null;
  private hasRead = false;
  private failing: string | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private gitTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly cfg: AntigravityConfig,
    private readonly log: (line: string) => void = (line) => console.error(`${new Date().toISOString()} ${line}`),
  ) {
    this.reader = new AntigravityReader({
      cliDir: cfg.cliDir,
      ideDir: cfg.ideDir,
      polyDir: cfg.polyDir,
      capture: cfg.capture,
    });
    const statePath = path.join(os.homedir(), '.sitrep', 'antigravity-reporter-state.json');
    this.saved = loadSaved(statePath, log, REPORTER_NAME);
  }

  async start(): Promise<void> {
    try {
      this.machine = await readMachine();
    } catch (err) {
      this.log(`${REPORTER_NAME}: stopping: this machine's id cannot be read: ${(err as Error).message}`);
      process.exit(1);
    }
    this.engineVersion = await detectAgyVersion(this.cfg.agyBin);
    this.log(
      `${REPORTER_NAME} ${VERSION}: reporting ${this.reader.dbPath} to ${this.cfg.serverUrl} as ${this.machine.name}` +
        `${this.engineVersion ? ` (Antigravity ${this.engineVersion})` : ''}, observe-only, capture ${this.cfg.capture}`,
    );
    if (!this.cfg.token) {
      this.log(`${REPORTER_NAME}: ANTIGRAVITY_REPORTER_TOKEN is not set; the server will refuse reports if it has an admin secret`);
    }

    this.tick();
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.gitTimer = setInterval(() => this.pollAllGit(), GIT_POLL_MS);
  }

  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.gitTimer) clearInterval(this.gitTimer);
    this.tickTimer = null;
    this.gitTimer = null;
    this.reader.reset();
  }

  private pollGitFor(id: string, r: ReportedSession, cwd: string): void {
    if (!cwd || !fs.existsSync(cwd)) return;
    void pollRepo(r.git, cwd, { saved: this.saved, id }).catch((err: Error) => {
      this.log(`${REPORTER_NAME}: git in ${cwd}: ${err.message}`);
    });
  }

  private pollAllGit(): void {
    for (const [id, r] of this.reported) {
      if (r.lastCwd) this.pollGitFor(id, r, r.lastCwd);
    }
  }

  private async send(snapshot: SessionSnapshot, now: number): Promise<void> {
    const id = snapshot.summary.conversationId;
    let r = this.reported.get(id);
    if (!r) {
      r = {
        transport: new Transport(this.cfg.serverUrl, this.cfg.token, HEARTBEAT_MS, this.log, REPORTER_NAME, id),
        sent: null,
        queuedEvents: new Set(),
        queuedRows: new Map(),
        rowWindowSince: now - LIVE_WINDOW_MS,
        git: emptyGit(),
        lastCwd: snapshot.summary.cwd,
      };
      this.reported.set(id, r);
      if (snapshot.summary.cwd) this.pollGitFor(id, r, snapshot.summary.cwd);
    } else if (snapshot.summary.cwd && snapshot.summary.cwd !== r.lastCwd) {
      r.lastCwd = snapshot.summary.cwd;
      this.pollGitFor(id, r, snapshot.summary.cwd);
    }

    const mapped = mapSession(snapshot, {
      version: VERSION,
      engineVersion: this.engineVersion,
      machine: this.machine,
      capture: this.cfg.capture,
      activityFeed: this.cfg.activityFeed,
      watched: r.transport.watch,
      git: r.git.placeCwd !== null ? r.git : null,
      now,
    });

    if (this.cfg.capture !== 'off') {
      const tailRows = mapped.rows.length > MAX_QUEUED_ROWS ? mapped.rows.slice(-MAX_QUEUED_ROWS) : mapped.rows;
      const freshRows: QueuedRow[] = [];
      for (const row of tailRows) {
        if (row.t0 < r.rowWindowSince) continue;
        const sig = rowSignature(row);
        if (r.queuedRows.get(row.id) === sig) continue;
        r.queuedRows.set(row.id, sig);
        freshRows.push(row);
      }
      if (freshRows.length > 0) r.transport.pushRows(freshRows);
      if (r.queuedRows.size > MAX_QUEUED_ROWS) {
        const retained = new Set(tailRows.map((row) => row.id));
        for (const rowId of r.queuedRows.keys()) {
          if (!retained.has(rowId)) r.queuedRows.delete(rowId);
        }
      }
    }

    const tailEvents = mapped.events.length > MAX_QUEUED_EVENTS ? mapped.events.slice(-MAX_QUEUED_EVENTS) : mapped.events;
    const freshEvents = tailEvents.filter((e) => !r.queuedEvents.has(e.id));
    if (freshEvents.length > 0) {
      r.transport.push(freshEvents);
      for (const e of freshEvents) r.queuedEvents.add(e.id);
    }
    if (r.queuedEvents.size > MAX_QUEUED_EVENTS) {
      const retained = new Set(tailEvents.map((e) => e.id));
      for (const eventId of r.queuedEvents) {
        if (!retained.has(eventId)) r.queuedEvents.delete(eventId);
      }
    }

    const report: Report = mapped.report;
    const body = JSON.stringify({ ...report, sentAt: 0, events: [] });
    const final = report.session.status === 'done';
    const changed = body !== r.sent;
    if (!final || changed) this.followed.add(id);
    if (final && !changed && !r.transport.queue.length && !r.transport.rowsPending()) return;
    if (!r.transport.ready(now, changed)) return;

    const outcome = await r.transport.send((events) => ({ ...report, events }), now);
    if (outcome === 'later') return;
    r.sent = body;
    if (final && !r.transport.queue.length && !r.transport.rowsPending()) {
      this.followed.delete(id);
      delete this.saved.gitBases[id];
      this.saved.save();
    }
  }

  /** One synchronous discovery pass; HTTP posts run per-session asynchronously without blocking reads. */
  tick(now = Date.now()): void {
    const seen = new Set<string>();
    const activeSince = now - this.cfg.activeWindowMs;
    const lookback = this.hasRead ? activeSince : activeSince - this.cfg.activeWindowMs;
    try {
      const sessions = this.reader.readSessions(lookback, [...this.followed], activeSince, now);
      for (const snapshot of sessions) {
        seen.add(snapshot.summary.conversationId);
        void this.send(snapshot, now).catch((err: Error) => this.log(`${REPORTER_NAME}: report: ${err.message}`));
      }
      this.hasRead = true;
      if (this.failing !== null) this.log(`${REPORTER_NAME}: reading Antigravity store again`);
      this.failing = null;
    } catch (err) {
      const message = (err as Error).message;
      if (message !== this.failing) this.log(`${REPORTER_NAME}: reading ${this.reader.dbPath}: ${message}`);
      this.failing = message;
      this.reader.reset();
      return;
    }

    for (const id of this.reported.keys()) if (!seen.has(id)) this.reported.delete(id);
    for (const id of this.followed) if (!seen.has(id)) this.followed.delete(id);
  }
}
