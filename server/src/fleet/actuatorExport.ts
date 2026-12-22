// Actuator-native JSONL exporters (actuator-sft, actuator-decision, actuator-router) over SITREP's stored sessions,
// rows, kept texts and feedback. Streams one session at a time, yielding via setImmediate() so large exports never
// buffer in memory or starve live reports and SSE streams.
import { setImmediate } from 'node:timers/promises';
import type { FleetDb, SessionRow } from './db.js';
import { costParts, fromJson, projectOf, providerOf, usageTotals } from './derive.js';
import type { Pricing } from './pricing.js';
import { ROWS_PAGE, type ExportFormat, type Feedback, type MachineInfo } from './protocol.js';

export type ActuatorExportFormat = Exclude<ExportFormat, 'raw'>;
export type ExportMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ExportMessage {
  role: ExportMessageRole;
  content: string;
}

export interface ActuatorExportOptions {
  home: string;
  pricing: Pricing;
  endOf: (row: SessionRow) => string | null;
  limit?: number | null;
}

const VALID_ROLES = new Set<string>(['system', 'user', 'assistant', 'tool']);

function isExportMessage(v: unknown): v is ExportMessage {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.role === 'string' && VALID_ROLES.has(o.role) && typeof o.content === 'string';
}

/** Parses a kept text part into messages: structured JSON message arrays expand with their roles, plain text takes `defaultRole`. */
function parseKeptMessages(raw: string, defaultRole: ExportMessageRole): ExportMessage[] {
  const trimmed = raw.trim();
  if (trimmed === '') return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isExportMessage)) {
        return parsed
          .map((m) => ({ role: m.role, content: m.content.trim() }))
          .filter((m) => m.content !== '');
      }
    } catch {
      // Truncated or plain text starting with '[' — emit verbatim under defaultRole.
    }
  }
  return [{ role: defaultRole, content: trimmed }];
}

function pushMessage(messages: ExportMessage[], msg: ExportMessage): void {
  const content = msg.content.trim();
  if (content === '') return;
  const prev = messages[messages.length - 1];
  if (prev && prev.role === msg.role && prev.content === content) return;
  messages.push({ role: msg.role, content });
}

interface SessionMessagesResult {
  messages: ExportMessage[];
  requestModel: string | null;
  rowInputTokens: number | null;
  rowOutputTokens: number | null;
}

/** Reads a single session's trace rows page by page and reconstructs main-loop canonical chat messages and fallback token totals. */
async function readSessionMessages(db: FleetDb, sessionId: string): Promise<SessionMessagesResult> {
  const messages: ExportMessage[] = [];
  let mainModel: string | null = null;
  let anyModel: string | null = null;
  let tokIn = 0;
  let tokOut = 0;
  let hasRowTokens = false;
  let after = 0;
  for (let page = db.rows(sessionId, { after }, ROWS_PAGE); page.length > 0; page = db.rows(sessionId, { after }, ROWS_PAGE)) {
    for (const r of page) {
      after = r.seq;
      if (r.kind === 'request') {
        if (r.model) {
          anyModel = r.model;
          if (r.agent_id === null) mainModel = r.model;
        }
        if (r.tok_in !== null || r.tok_out !== null) {
          hasRowTokens = true;
          tokIn += (r.tok_in ?? 0) + (r.tok_cr ?? 0) + (r.tok_cw ?? 0);
          tokOut += r.tok_out ?? 0;
        }
      }
      // Keep only main-loop rows in the exported conversation so subagent prompts, replies, and tool calls never interleave into the main transcript.
      if (r.agent_id !== null || r.kept !== 1) continue;
      const parts = new Map(db.rowTexts(sessionId, r.id).map((t) => [t.part, t.text] as const));
      if (r.kind === 'turn' || r.kind === 'request') {
        const prompt = parts.get('prompt');
        if (prompt !== undefined) {
          for (const m of parseKeptMessages(prompt, 'user')) pushMessage(messages, m);
        }
        const message = parts.get('message');
        if (message !== undefined) {
          for (const m of parseKeptMessages(message, 'assistant')) pushMessage(messages, m);
        }
      } else if (r.kind === 'tool') {
        const input = parts.get('input')?.trim();
        const output = parts.get('output')?.trim();
        if (input) pushMessage(messages, { role: 'assistant', content: `[tool_call: ${r.tool ?? 'tool'}] ${input}` });
        if (output) pushMessage(messages, { role: 'tool', content: output });
      }
    }
    if (page.length === ROWS_PAGE) await setImmediate();
  }
  return {
    messages,
    requestModel: mainModel ?? anyModel,
    rowInputTokens: hasRowTokens ? tokIn : null,
    rowOutputTokens: hasRowTokens ? tokOut : null,
  };
}

/** Numeric feedback scores only; null and non-numeric entries are omitted (never coerced to 0.0). */
function numericScoresOf(feedback: readonly Feedback[]): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const f of feedback) {
    if (typeof f.score === 'number' && Number.isFinite(f.score)) scores[f.key] = f.score;
  }
  return scores;
}

/** Non-null labeled feedback fields for decision datasets; exact "true"/"false" strings become booleans. */
function expectedOutputOf(feedback: readonly Feedback[]): Record<string, boolean | string | number> {
  const out: Record<string, boolean | string | number> = {};
  for (const f of feedback) {
    if (f.value !== null && f.value.trim() !== '') {
      const v = f.value.trim();
      if (v === 'true') out[f.key] = true;
      else if (v === 'false') out[f.key] = false;
      else out[f.key] = v;
    } else if (typeof f.score === 'number' && Number.isFinite(f.score)) {
      out[f.key] = f.score;
    }
  }
  return out;
}

/** Prompt prefix through the last `user` turn (strips trailing `assistant`/`tool` completions); empty when no `user` turn exists. */
function routerPromptPrefix(messages: readonly ExportMessage[]): ExportMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') return messages.slice(0, i + 1);
  }
  return [];
}

/** Streams canonical Actuator JSONL rows (`actuator-sft`, `actuator-decision`, `actuator-router`), one session at a time. */
export async function* actuatorExportLines(
  db: FleetDb,
  rows: readonly SessionRow[],
  format: ActuatorExportFormat,
  { home, pricing, endOf, limit = null }: ActuatorExportOptions,
): AsyncGenerator<string> {
  if (limit !== null && limit <= 0) return;
  let emitted = 0;
  for (const row of rows) {
    const { messages, requestModel, rowInputTokens, rowOutputTokens } = await readSessionMessages(db, row.id);
    if (messages.length === 0) {
      await setImmediate();
      continue;
    }
    const feedback = db.feedbackOf([row.id]);
    const model = row.model ?? requestModel ?? null;
    const provider = providerOf(row);
    const project = projectOf(row, home) || null;
    const machine = fromJson<MachineInfo>(row.machine_json)?.name ?? null;
    const endedAt = row.dropped_at ?? row.ended_at ?? row.last_seen_at;
    const durationSec = Math.max(0, Math.round((endedAt - row.started_at) / 1000));
    const costUsd = costParts(pricing, row).usd;

    if (format === 'actuator-sft') {
      const usage = usageTotals(row);
      const inputTokens = usage !== null ? usage.input + usage.cacheRead + usage.cacheWrite : rowInputTokens;
      const outputTokens = usage !== null ? usage.output : rowOutputTokens;
      const scores = numericScoresOf(feedback);
      yield `${JSON.stringify({
        messages,
        metadata: {
          session_id: row.id,
          model,
          provider,
          project,
          machine,
          end_reason: endOf(row),
          ...(Object.keys(scores).length > 0 ? { scores } : {}),
        },
        metrics: {
          cost_usd: costUsd,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          duration_sec: durationSec,
        },
      })}\n`;
      emitted++;
    } else if (format === 'actuator-router') {
      // Emit only the prompt prefix through the last user turn so multi-model traces group cleanly without answer leakage.
      // Missing models or empty prompt prefixes are omitted, never filled with 0.0 or empty placeholders.
      const promptMessages = routerPromptPrefix(messages);
      if (model !== null && model.trim() !== '' && promptMessages.length > 0) {
        yield `${JSON.stringify({
          messages: promptMessages,
          metadata: {
            model,
            session_id: row.id,
            provider,
            project,
          },
          scores: numericScoresOf(feedback),
          metrics: {
            cost_usd: costUsd,
            duration_sec: durationSec,
          },
        })}\n`;
        emitted++;
      }
    } else {
      const expectedOutput = expectedOutputOf(feedback);
      if (Object.keys(expectedOutput).length > 0) {
        yield `${JSON.stringify({
          state: { messages },
          expected_output: expectedOutput,
          session_id: row.id,
          metadata: {
            model,
            provider,
            project,
          },
        })}\n`;
        emitted++;
      }
    }
    if (limit !== null && emitted >= limit) return;
    await setImmediate();
  }
}
