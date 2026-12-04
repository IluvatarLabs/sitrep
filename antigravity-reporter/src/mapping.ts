// Pure mapper: Antigravity SessionSnapshot -> SITREP Report, ActivityEvent[] and QueuedRow[].
// Zero filesystem or network I/O here so every mapping rule can be tested directly on synthetic fixtures.
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  callHash,
  errorKey,
  LIMITS,
  MAIN_LOOP,
  reporterOf,
  type ActivityEvent,
  type AgentReport,
  type AgentStatus,
  type CaptureLevel,
  type ContextFill,
  type Failure,
  type FilesReport,
  type GitInfo,
  type MachineInfo,
  type ModelUsage,
  type Report,
  type RowText,
  type SessionReport,
  type TextPart,
  type ToolOutcome,
} from '../../server/src/fleet/protocol.js';
import { clip, countsByTool, excerpt, lastSegment, promptName, rawText, shortName, type QueuedRow } from '../../codex-reporter/src/report.js';
import { cleanPromptText, isShellTool, summarizeAntigravityCall, type ParsedTranscript, type SessionSnapshot, type SubagentSnapshot, type TranscriptToolCall } from './reader.js';

export const PROVIDER = 'antigravity';
export const REPORTER_NAME = reporterOf(PROVIDER);

/** Why an open Antigravity session leaves the board when idle past the active window. */
export const INACTIVE_REASON = 'inactive';

export interface GitSnapshot {
  projectRoot: string | null;
  repoName: string | null;
  git: GitInfo | null;
  files: FilesReport | null;
}

export interface MapMeta {
  version: string;
  engineVersion: string | null;
  machine: MachineInfo;
  capture: CaptureLevel;
  activityFeed: boolean;
  /** Loops currently watched by a dashboard viewer (`@orchestrator` or a subagent id). */
  watched: readonly string[];
  git: GitSnapshot | null;
  now: number;
}

export interface MappedSession {
  report: Report;
  events: ActivityEvent[];
  rows: QueuedRow[];
}

const NO_CONTEXT: ContextFill = { tokens: null, window: null, percent: null };

function contextOf(t: ParsedTranscript | null): ContextFill {
  if (!t || t.contextTokens === null) return NO_CONTEXT;
  return { tokens: t.contextTokens, window: null, percent: null };
}

/** Merges multiple ModelUsage lists into one per-(model, tier) list, capped at LIMITS.usageModels. */
export function mergeUsage(lists: readonly (readonly ModelUsage[])[]): ModelUsage[] {
  const merged = new Map<string, ModelUsage>();
  for (const list of lists) {
    for (const row of list) {
      const key = `${row.model}\u0000${row.tier}`;
      const existing = merged.get(key) ?? {
        model: clip(row.model, LIMITS.short),
        tier: row.tier,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      };
      existing.tokens.input += row.tokens.input;
      existing.tokens.output += row.tokens.output;
      existing.tokens.cacheRead += row.tokens.cacheRead;
      existing.tokens.cacheWrite += row.tokens.cacheWrite;
      existing.tokens.cacheWrite1h += row.tokens.cacheWrite1h;
      merged.set(key, existing);
    }
  }
  return [...merged.values()].slice(0, LIMITS.usageModels);
}

/** Classifies a subagent's live status from its DB row, descriptor state, and transcript. */
export function subagentStatus(sub: SubagentSnapshot): AgentStatus {
  if (sub.summary) {
    if (sub.summary.status === 'CASCADE_RUN_STATUS_RUNNING' || sub.summary.notFullyIdle) return 'running';
    if (sub.summary.killed || sub.descriptor?.state === 'SUBAGENT_STATE_KILLED') return 'aborted';
    if (sub.transcript?.lastModelError) return 'failed';
    if (sub.summary.status === 'CASCADE_RUN_STATUS_IDLE') return 'done';
  }
  if (sub.descriptor?.state === 'SUBAGENT_STATE_KILLED') return 'aborted';
  if (sub.transcript?.toolOpen) return 'running';
  if (sub.transcript?.lastModelError) return 'failed';
  if (sub.transcript && sub.transcript.requests.length > 0) return 'done';
  return 'queued';
}

function buildFailure(t: ParsedTranscript | null, now: number): Failure | null {
  if (!t) return null;
  if (t.lastModelError) {
    return {
      class: 'Model API error',
      at: t.lastModelError.at || now,
      tool: 'model request',
      call: 'planner response',
      exitCode: null,
      outputTail: [clip(t.lastModelError.message, LIMITS.line)],
      evidence: [clip(`step ${String(t.lastModelError.stepIndex)} ended with status ERROR`, LIMITS.line)],
      retriedAs: null,
    };
  }
  if (t.lastToolFailure) {
    const f = t.lastToolFailure;
    return {
      class: f.status === 'denied' ? 'Blocked by permission' : 'Tool error',
      at: f.completedAt ?? f.startedAt ?? now,
      tool: clip(f.name, LIMITS.short),
      call: summarizeAntigravityCall(f.name, f.args),
      exitCode: null,
      outputTail: f.error ? f.error.split('\n').slice(-LIMITS.outputLines).map((l) => clip(l, LIMITS.line)) : [],
      evidence: [clip(`${f.name} ended with status ERROR`, LIMITS.line)],
      retriedAs: null,
    };
  }
  return null;
}

function mapSubagent(rootId: string, sub: SubagentSnapshot, sessionStartedAt: number, meta: MapMeta): AgentReport {
  const t = sub.transcript;
  const status = subagentStatus(sub);
  const startedAt = t?.startedAt ?? sub.summary?.lastModifiedAt ?? sessionStartedAt;
  const lastActivityAt = t?.lastActivityAt ?? sub.summary?.lastModifiedAt ?? null;
  const endedAt = status === 'running' || status === 'queued' ? null : (lastActivityAt ?? startedAt);
  const type = clip(sub.descriptor?.typeName || sub.summary?.agentName || 'subagent', LIMITS.short);
  const role = sub.descriptor?.role?.trim() || '';
  const name = role ? clip(role, LIMITS.name) : null;
  const description = shortName(role || sub.summary?.title || t?.firstSystemPrompt || t?.firstUserPrompt || type, LIMITS.text) || type;
  const watched = meta.activityFeed && meta.watched.includes(sub.id);
  const countsMap = new Map(Object.entries(t?.toolCounts ?? {}));

  return {
    id: clip(sub.id, LIMITS.id),
    parentId: sub.parentId === rootId ? null : clip(sub.parentId, LIMITS.id),
    kind: 'subagent',
    type,
    name,
    description,
    model: t?.model ? clip(t.model, LIMITS.short) : null,
    effort: t?.effort ?? null,
    effortSource: t?.effort ? 'observed' : 'unknown',
    status,
    startedAt: startedAt > 0 ? startedAt : meta.now,
    endedAt,
    context: contextOf(t),
    costUsdEst: null,
    // Omit when transcript is missing so unknown stays "—" and resumed sessions never double-book spend.
    ...(t !== null ? { usageByModel: t.usageByModel } : {}),
    skills: [],
    lastTool: t?.lastTool ? clip(t.lastTool, LIMITS.short) : null,
    toolCalls: t ? t.tools.length : 0,
    toolCounts: t ? countsByTool(countsMap) : null,
    steps: t ? { done: t.requests.length, total: null } : null,
    blowouts: t ? t.blowouts.length : null,
    toolFailures: t ? t.consecutiveToolFailures : null,
    failure: status === 'failed' ? buildFailure(t, meta.now) : null,
    promptExcerpt: excerpt(t?.firstSystemPrompt || t?.firstUserPrompt || role),
    answerExcerpt: t?.lastAssistantText ? excerpt(t.lastAssistantText) : null,
    ...(watched && t && t.activity.length > 0 ? { activity: t.activity } : {}),
    lastActivityAt,
    toolOpen: status === 'running' && Boolean(t?.toolOpen),
  };
}

function rawParts(capture: CaptureLevel, parts: Partial<Record<TextPart, string | null | undefined>>): { raw?: RowText } {
  if (capture !== 'full') return {};
  const entries = Object.entries(parts).flatMap(([k, v]) => (v ? [[k, rawText(v)]] : []));
  return entries.length > 0 ? { raw: Object.fromEntries(entries) as RowText } : {};
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function toolOutcomeOf(call: TranscriptToolCall): ToolOutcome | null {
  if (call.status === 'ok') return 'ok';
  if (call.status === 'failed') return 'failed';
  if (call.status === 'denied') return 'denied';
  return null;
}

/** Converts one loop's parsed transcript into SITREP trace rows (turns for main loop only, requests and tool calls for all loops). */
function rowsForLoop(t: ParsedTranscript, agentId: string | null, capture: CaptureLevel, sessionDone: boolean, lastActivityAt: number | null): QueuedRow[] {
  const prefix = agentId === null ? '' : `${agentId}:`;
  const rows: QueuedRow[] = [];

  if (agentId === null) {
    for (let i = 0; i < t.turns.length; i++) {
      const turn = t.turns[i]!;
      const nextTurn = t.turns[i + 1];
      let t1: number | null = null;
      let end: 'answer' | 'error' | null = null;
      if (nextTurn) {
        t1 = nextTurn.at >= turn.at ? nextTurn.at : null;
        end = 'answer';
      } else if (sessionDone || (t.lastStepType === 'PLANNER_RESPONSE' && !t.toolOpen)) {
        t1 = lastActivityAt && lastActivityAt >= turn.at ? lastActivityAt : null;
        end = t.lastModelError ? 'error' : 'answer';
      }
      rows.push({
        id: clip(`${prefix}turn:${String(turn.stepIndex)}`, LIMITS.id),
        kind: 'turn',
        agentId: null,
        t0: turn.at,
        t1,
        end,
        ...rawParts(capture, { prompt: turn.prompt }),
      });
    }
  }

  for (const req of t.requests) {
    rows.push({
      id: clip(`${prefix}req:${String(req.stepIndex)}`, LIMITS.id),
      kind: 'request',
      agentId,
      t0: req.at,
      t1: null,
      model: req.model ? clip(req.model, LIMITS.short) : null,
      effort: req.effort ? clip(req.effort, LIMITS.short) : null,
      tokens: req.input + req.output + req.cacheRead + req.cacheWrite > 0
        ? { input: req.input, output: req.output, cacheRead: req.cacheRead, cacheWrite: req.cacheWrite }
        : null,
      stop: req.status === 'ERROR' ? 'error' : req.toolCount > 0 ? 'tool_use' : req.status === 'DONE' ? 'end_turn' : null,
      ...rawParts(capture, { message: req.text, thinking: req.thinking }),
    });
  }

  for (const call of t.tools) {
    if (call.status === 'running') continue; // Rows are emitted once a tool call finishes.
    const outcome = toolOutcomeOf(call);
    const key = (outcome === 'failed' || outcome === 'denied') && call.error ? errorKey(call.name, call.error, isShellTool(call.name)) : null;
    rows.push({
      id: clip(`${prefix}tool:${String(call.plannerStep)}:${String(call.index)}`, LIMITS.id),
      kind: 'tool',
      agentId,
      t0: call.startedAt,
      t1: call.completedAt,
      tool: clip(call.name, LIMITS.short),
      outcome,
      exit: null, // Never parsed from unstructured output text per protocol.ts.
      callHash: callHash(call.name, call.argsJson),
      errorHash: key === null ? null : sha256Hex(key),
      ...rawParts(capture, { input: call.argsJson, output: call.output ?? call.error }),
    });
  }

  rows.sort((a, b) => a.t0 - b.t0 || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows;
}

/** Collects deterministic ActivityEvents (edits, blowouts, model errors, subagent spawns) for a session. */
function eventsForSession(snapshot: SessionSnapshot, agents: readonly AgentReport[], now: number): ActivityEvent[] {
  const sid = snapshot.summary.conversationId;
  const events: ActivityEvent[] = [];

  const collectLoopEvents = (t: ParsedTranscript | null, agentId: string | null) => {
    if (!t) return;
    const loopKey = agentId ?? 'main';
    for (const edit of t.edits) {
      if (!edit.path.startsWith('/')) continue;
      events.push({
        id: clip(`${sid}:${loopKey}:edit:${String(edit.stepIndex)}:${String(edit.toolIndex)}`, LIMITS.id),
        t: edit.at || now,
        kind: 'edit',
        agentId,
        text: clip(`edited ${path.posix.basename(edit.path)}`, LIMITS.text),
        data: { path: clip(edit.path, LIMITS.path) },
      });
    }
    for (const blow of t.blowouts) {
      events.push({
        id: clip(`${sid}:${loopKey}:blow:${String(blow.stepIndex)}`, LIMITS.id),
        t: blow.at || now,
        kind: 'blow',
        agentId,
        text: 'auto-compacted context',
        data: { kind: 'auto-compact', tokensBefore: blow.tokensBefore, tokensAfter: blow.tokensAfter },
      });
    }
    if (agentId === null && t.lastModelError) {
      events.push({
        id: clip(`${sid}:main:fail:${String(t.lastModelError.stepIndex)}`, LIMITS.id),
        t: t.lastModelError.at || now,
        kind: 'fail',
        agentId: null,
        text: clip(`turn ended with an error (${t.lastModelError.category})`, LIMITS.text),
        data: { category: clip(t.lastModelError.category, LIMITS.short) },
      });
    }
  };

  collectLoopEvents(snapshot.transcript, null);
  for (const sub of snapshot.subagents) {
    collectLoopEvents(sub.transcript, clip(sub.id, LIMITS.id));
  }

  for (const agent of agents) {
    events.push({
      id: clip(`${sid}:${agent.id}:spawn`, LIMITS.id),
      t: agent.startedAt,
      kind: 'spawn',
      agentId: agent.id,
      text: clip(`spawned ${agent.type}${agent.name ? ` ${agent.name}` : ''}`, LIMITS.text),
      data: null,
    });
  }

  events.sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return events;
}

/** Keeps total activity feed summary characters within LIMITS.activityChars (orchestrator first, then agents). */
function capActivity(report: Report): void {
  let spent = 0;
  for (const holder of [report.session, ...report.agents]) {
    const size = holder.activity?.reduce((sum, e) => sum + e.text.length, 0) ?? 0;
    if (spent + size > LIMITS.activityChars) delete holder.activity;
    else spent += size;
  }
}

/** Maps one Antigravity SessionSnapshot into a validated-shape SITREP Report, its ActivityEvents, and its TraceRows. */
export function mapSession(snapshot: SessionSnapshot, meta: MapMeta): MappedSession {
  const { summary, transcript, subagents, surface, active } = snapshot;
  const sid = summary.conversationId;
  const startedAtCandidates = [transcript?.startedAt, summary.lastUserInputAt, summary.lastModifiedAt].filter((v): v is number => typeof v === 'number' && v > 0);
  const startedAt = startedAtCandidates.length > 0 ? Math.min(...startedAtCandidates) : meta.now;
  const lastActivityAt = Math.max(transcript?.lastActivityAt ?? 0, summary.lastModifiedAt) || null;

  const agents = subagents
    .map((sub) => mapSubagent(sid, sub, startedAt, meta))
    .sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(-LIMITS.agents);

  const anyAgentRunning = agents.some((a) => a.status === 'running');
  const killed = summary.killed;
  const done = killed || !active;
  const running =
    !done &&
    (summary.status === 'CASCADE_RUN_STATUS_RUNNING' ||
      summary.notFullyIdle ||
      anyAgentRunning ||
      (summary.fromIdeFallback && Boolean(transcript?.toolOpen)));
  const waitingForUser = !done && !running && summary.status === 'CASCADE_RUN_STATUS_WAITING_FOR_USER';

  const status: SessionReport['status'] = done ? 'done' : running ? 'running' : 'waiting';
  const waitReason: SessionReport['waitReason'] = done || running ? null : waitingForUser ? 'input' : 'idle';
  const endReason: string | null = killed ? 'killed' : done ? INACTIVE_REASON : null;

  const name =
    shortName(summary.title, 80) ||
    promptName(transcript?.firstUserPrompt ?? null, 80) ||
    shortName(cleanPromptText(summary.preview), 80) ||
    (summary.cwd ? shortName(lastSegment(summary.cwd), 80) : '') ||
    'Antigravity session';

  const hasUsage = transcript !== null || subagents.some((s) => s.transcript !== null);
  const totalUsage = hasUsage
    ? mergeUsage([
        transcript ? transcript.usageByModel : [],
        ...subagents.map((s) => (s.transcript ? s.transcript.usageByModel : [])),
      ])
    : null;

  const watchedMain = meta.activityFeed && meta.watched.includes(MAIN_LOOP);
  const countsMap = new Map(Object.entries(transcript?.toolCounts ?? {}));
  const loop = transcript
    ? {
        skills: [],
        lastTool: transcript.lastTool ? clip(transcript.lastTool, LIMITS.short) : null,
        toolCalls: transcript.tools.length,
        toolCounts: countsByTool(countsMap),
        steps: { done: transcript.requests.length, total: null },
      }
    : null;

  const session: SessionReport = {
    id: clip(sid, LIMITS.id),
    name,
    status,
    waitReason,
    waitNote: null,
    endReason,
    resumeId: clip(sid, LIMITS.id),
    startedAt,
    cwd: summary.cwd,
    projectRoot: meta.git?.projectRoot ?? (summary.cwd || null),
    repoName: meta.git?.repoName ?? null,
    git: meta.git?.git ?? null,
    model: transcript?.model ? clip(transcript.model, LIMITS.short) : null,
    effort: transcript?.effort ?? null,
    context: contextOf(transcript),
    costUsd: null,
    // Omit until at least one transcript has been read so unknown stays "—" and resumed sessions never double-book spend.
    ...(totalUsage !== null ? { usageByModel: totalUsage } : {}),
    rateLimits: [],
    blowouts: transcript ? transcript.blowouts.length : null,
    toolFailures: transcript ? transcript.consecutiveToolFailures : null,
    plan: transcript?.plan ?? null,
    loop,
    files: meta.git?.files ?? null,
    attached: null,
    activityFeed: meta.activityFeed,
    ...(watchedMain && transcript && transcript.activity.length > 0 ? { activity: transcript.activity } : {}),
    respond: { level: 'off', accepts: [], limits: ['observe-only'] },
    lastActivityAt,
    toolOpen: running && Boolean(transcript?.toolOpen),
  };

  const report: Report = {
    v: 1,
    sentAt: meta.now,
    provider: PROVIDER,
    reporter: {
      name: REPORTER_NAME,
      version: meta.version,
      engineVersion: meta.engineVersion,
      hostSurface: surface,
    },
    machine: meta.machine,
    session,
    agents,
    events: [],
  };

  capActivity(report);

  const events = eventsForSession(snapshot, agents, meta.now);
  const rows: QueuedRow[] = [];
  if (meta.capture !== 'off') {
    if (transcript) rows.push(...rowsForLoop(transcript, null, meta.capture, done, lastActivityAt));
    for (const sub of subagents) {
      if (sub.transcript) rows.push(...rowsForLoop(sub.transcript, clip(sub.id, LIMITS.id), meta.capture, done, sub.transcript.lastActivityAt));
    }
    rows.sort((a, b) => a.t0 - b.t0 || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  return { report, events, rows };
}
