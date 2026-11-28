// opencode-reporter: the one process per machine that reports the sessions of OpenCode's background service (OpenCode 2) to the
// dashboard server and answers their permission requests and questions from it. It speaks to OpenCode only through
// OpenCode's own client (opencode.ts) and posts each board session's report with codex-reporter's transport, machine identity,
// redaction, git reading and the server half of answering, imported, not copied, as hermes-reporter imports them. A pass every
// second, a heartbeat every 5 s, git every 10 s. Configuration is the env file codex-reporter and hermes-reporter share
// (codex-reporter/src/config.ts: CODEX_REPORTER_SERVER_URL, CODEX_REPORTER_TOKEN, CODEX_REPORTER_CAPTURE), plus:
//
//   CODEX_REPORTER_RESPOND        off | questions | questions-and-plans | everything (default everything), read as codex-reporter
//                                 reads it: one level per machine for both reporters
//   CODEX_REPORTER_ACTIVITY_FEED  on unless "off", "false" or "0"
//   XDG_STATE_HOME                where OpenCode's state folder is, when it is not the default (~/.local/state)
import os from 'node:os';
import path from 'node:path';
import { LIMITS, RESPOND_LEVELS, RESPOND_LIMITS, reporterOf, type AgentReport, type MachineInfo, type Report, type RespondLevel } from '../../server/src/fleet/protocol.js';
import { AskChannel } from '../../codex-reporter/src/asks.js';
import { capture, env, serverUrl, token } from '../../codex-reporter/src/config.js';
import { pollRepo } from '../../codex-reporter/src/git.js';
import { readMachine } from '../../codex-reporter/src/machine.js';
import { clip, countsByTool, excerpt, promptName, shortName } from '../../codex-reporter/src/report.js';
import { loadSaved } from '../../codex-reporter/src/saved.js';
import { Transport } from '../../codex-reporter/src/transport.js';
import { Asks } from './asks.js';
import { effortOf, Fleet, type Board, type Session } from './fleet.js';
import { follow } from './opencode.js';
// This package's manifest: the build copies it beside dist/opencode-reporter/src/, so the same import finds it there.
import manifest from '../package.json' with { type: 'json' };

export const VERSION = manifest.version;
const PROVIDER = 'opencode';
const NAME = reporterOf(PROVIDER);
const TICK_MS = 1000;
const HEARTBEAT_MS = 5000;
const GIT_POLL_MS = 10_000;

/** Each line with its UTC time, as codex-reporter's. */
const log = (line: string) => console.error(`${new Date().toISOString()} ${line}`);

const rawLevel = env('CODEX_REPORTER_RESPOND') || 'everything';
/** The respond level: anything else reads as `off` (codex-reporter/src/main.ts:44-48). */
const level: RespondLevel = (RESPOND_LEVELS as readonly string[]).includes(rawLevel) ? (rawLevel as RespondLevel) : 'off';
const activityFeed = !['off', 'false', '0'].includes(env('CODEX_REPORTER_ACTIVITY_FEED').toLowerCase());

/** The deliveries acted on and each session's git base, in a file of this reporter's own (codex-reporter's shape). */
const saved = loadSaved(path.join(os.homedir(), '.sitrep', 'opencode-reporter-state.json'), log, NAME);
let machine: MachineInfo;
const fleet = new Fleet(activityFeed, log);
const reported = new Map<string, { transport: Transport; sent: string | null }>();
const channel = new AskChannel(serverUrl, token, saved, () => machine?.id ?? null);
const asks = new Asks(fleet, channel, level, activityFeed, (id) => reported.get(id)?.transport);

// ---- the report ------------------------------------------------------------------------------------

const cwdOf = (s: Session): string => path.join(s.directory, s.subpath ?? '');

/** A descendant as one of the board's agents: an OpenCode subagent session, its task its title and its `subagent` call's prompt. */
function agentReport(b: Board, s: Session, ready: boolean): AgentReport {
  const status = s.running ? 'running' : s.outcome === 'failed' ? 'failed' : s.outcome === 'interrupted' ? 'aborted' : s.outcome === 'succeeded' ? 'done' : 'running';
  const effort = effortOf(s.model);
  return {
    id: clip(s.id, LIMITS.id),
    parentId: s.parentId === b.root.id || s.parentId === null ? null : clip(s.parentId, LIMITS.id),
    kind: 'subagent',
    type: clip(s.agent ?? 'subagent', LIMITS.short),
    name: null,
    description: shortName(s.title, LIMITS.text),
    model: s.model ? clip(s.model.id, LIMITS.short) : null,
    effort,
    effortSource: effort ? 'observed' : 'unknown',
    status,
    startedAt: s.createdAt,
    endedAt: status === 'running' ? null : s.endedAt,
    context: fleet.contextOf(s),
    costUsdEst: null,
    ...(ready ? { usageByModel: fleet.usageOf([s]) } : {}),
    skills: [],
    lastTool: s.lastTool && clip(s.lastTool, 120),
    toolCalls: s.toolCalls,
    toolCounts: countsByTool(s.toolCounts),
    steps: { done: s.requests, total: null },
    blowouts: s.blowouts,
    toolFailures: s.failures,
    failure: status === 'failed' ? s.failure : null,
    promptExcerpt: excerpt(b.prompts.get(s.id)),
    answerExcerpt: s.answer ? excerpt(s.answer) : null,
    ...(s.activity.length ? { activity: s.activity } : {}),
    lastActivityAt: s.lastActivityAt,
    toolOpen: s.running && s.toolOpen,
  };
}

/**
 * A board session as one report, hermes-reporter's shape: its root's state, its family's
 * usage once every member's messages are read through, its descendants as agents (the newest LIMITS.agents), and its open asks
 * while the server takes answers for it. What OpenCode does not record is left unknown.
 */
function buildReport(b: Board, now: number, responding: boolean): Report {
  const root = b.root;
  const family = fleet.familyOf(b);
  const ready = fleet.usageReady(b);
  const state = fleet.statusOf(b);
  return {
    v: 1,
    sentAt: now,
    provider: PROVIDER,
    // OpenCode records no client per session: no host surface.
    reporter: { name: NAME, version: VERSION, engineVersion: fleet.link?.version ?? null, hostSurface: null },
    machine,
    session: {
      id: root.id,
      name: shortName(root.title, 80) || promptName(b.firstPrompt, 80) || 'OpenCode session',
      ...state,
      endReason: state.status === 'done' ? b.endReason : null,
      resumeId: root.id,
      startedAt: root.createdAt,
      cwd: cwdOf(root),
      projectRoot: b.projectRoot,
      repoName: b.repoName,
      git: b.git,
      model: root.model ? clip(root.model.id, 120) : null,
      effort: effortOf(root.model),
      context: fleet.contextOf(root),
      costUsd: null,
      ...(ready ? { usageByModel: fleet.usageOf(family) } : {}),
      rateLimits: [],
      blowouts: root.blowouts,
      toolFailures: root.failures,
      plan: b.plan ? { title: null, source: 'TodoWrite', steps: b.plan } : null,
      loop: { skills: [], lastTool: root.lastTool && clip(root.lastTool, 120), toolCalls: root.toolCalls, toolCounts: countsByTool(root.toolCounts), steps: { done: root.requests, total: null } },
      files: b.files,
      attached: null,
      activityFeed,
      ...(root.activity.length ? { activity: root.activity } : {}),
      respond: asks.info,
      ...(responding ? { asks: asks.asksFor(root.id).slice(0, RESPOND_LIMITS.asks) } : {}),
      lastActivityAt: root.lastActivityAt,
      toolOpen: root.running && root.toolOpen,
    },
    agents: family
      .slice(1)
      .sort((x, y) => x.createdAt - y.createdAt)
      .slice(-LIMITS.agents)
      .map((s) => agentReport(b, s, ready)),
    events: [],
  };
}

// ---- the process --------------------------------------------------------------------------------------

/** Git in the board's folder (codex-reporter/src/git.ts pollRepo), its base saved. */
async function pollGit(b: Board): Promise<void> {
  const cwd = cwdOf(b.root);
  await pollRepo(b, cwd, { saved, id: b.root.id }).catch((err: Error) => log(`${NAME}: git in ${cwd}: ${err.message}`));
}

/**
 * Posts a board's report when one is due (hermes-reporter/src/main.ts send): a live one when it changed or for the heartbeat; a
 * final one (done) once what changed is read, until the server takes it and its rows, then the board is forgotten. Deliveries in a
 * reply are refused: OpenCode takes no message or command.
 */
async function send(b: Board, now: number): Promise<void> {
  const id = b.root.id;
  let r = reported.get(id);
  if (!r) {
    r = { transport: new Transport(serverUrl, token, HEARTBEAT_MS, log, NAME, id), sent: null };
    reported.set(id, r);
  }
  const tr = r.transport;
  tr.push(fleet.drainEvents(b));
  tr.pushRows(fleet.drainRows(b));
  if (b.placeCwd === null) void pollGit(b); // the first read at once, not a poll interval later
  const report = buildReport(b, now, tr.respond);
  const final = report.session.status === 'done';
  if (final && fleet.reading(b)) return;
  const body = JSON.stringify({ ...report, sentAt: 0, events: [] });
  if (!tr.ready(now, body !== r.sent)) return;
  const outcome = await tr.send((events) => ({ ...report, events }), now);
  if (outcome === 'later') return;
  r.sent = body;
  if (outcome === 'ok') {
    fleet.setWatched(b, tr.watch);
    for (const d of tr.deliveries.splice(0)) if (channel.acted(d.id)) channel.result(id, d.id, 'refused');
  }
  // Forgotten once taken, unless something it recorded since followed it again (fleet.ts apply).
  if (final && b.endReason !== null && !tr.queue.length && !tr.rowsPending() && fleet.boards.get(id) === b) {
    fleet.forget(b);
    reported.delete(id);
    delete saved.gitBases[id];
    saved.save();
  }
}

/**
 * Each pass decides synchronously; the sessions changed since their last read are read again (fleet.pass), and posts run on their
 * own (one per board at a time), so a slow server never stalls reading.
 */
let flushing = false;
function tick(): void {
  const now = Date.now();
  fleet.pass();
  // No service: nothing is reported, and the server's silence timer ends the sessions.
  if (fleet.link) for (const b of [...fleet.boards.values()]) void send(b, now).catch((err: Error) => log(`${NAME}: report: ${err.message}`));
  asks.pass();
  if (flushing) return;
  flushing = true;
  void channel.flush().finally(() => (flushing = false));
}

async function main(): Promise<void> {
  try {
    machine = await readMachine();
  } catch (err) {
    // machine.ts makes an id only for a missing file; any other failure stops this reporter, loudly, until it is fixed.
    log(`${NAME}: stopping: this machine's id cannot be read: ${(err as Error).message}`);
    process.exit(1);
  }
  log(`${NAME} ${VERSION}: reporting to ${serverUrl} as ${machine.name} (respond ${level}, activity feed ${activityFeed ? 'on' : 'off'}, capture ${capture})`);
  if (!token) log(`${NAME}: CODEX_REPORTER_TOKEN is not set; the server will refuse reports if it has an admin secret`);
  setInterval(tick, TICK_MS);
  setInterval(() => {
    for (const b of fleet.boards.values()) if (b.endReason === null) void pollGit(b);
  }, GIT_POLL_MS);
  // The service's state, logged once per change; never its password.
  let said = '';
  const say = (line: string) => {
    if (line !== said) log(`${NAME}: ${line}`);
    said = line;
  };
  void follow(env('XDG_STATE_HOME'), {
    up: (link) => {
      say(`OpenCode's background service ${link.version} at ${link.url}`);
      fleet.connected(link);
    },
    event: (e) => fleet.event(e),
    down: (why) => {
      say(`no OpenCode background service (${why}); waiting`);
      fleet.disconnected();
    },
  });
  const stop = () => process.exit(0);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main();
