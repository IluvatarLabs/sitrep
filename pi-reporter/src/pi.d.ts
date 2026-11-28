// The members of Pi's extension API the reporter uses, written from Pi's own declarations at earendil-works/pi v1.6.1
// (ef4a1cfcca62): packages/coding-agent/src/core/extensions/types.ts (the events, ExtensionContext, ExtensionAPI.on),
// src/core/session-manager.ts (the entries, ReadonlySessionManager), packages/ai/src/types.ts (messages, Usage). Pi maps
// `@earendil-works/pi-coding-agent` to its own running module for every extension (docs/extensions.md "Available
// Imports"), so nothing of it is installed here: the Claude mod declares Claude Code's API the same way
// (mod/claude-reporter/typecheck.sh says how to get those declarations). Only what the reporter reads is declared.
declare module '@earendil-works/pi-coding-agent' {
  /** Pi's version (src/config.ts:607). */
  export const VERSION: string;

  /** packages/ai/src/types.ts:473-500; `cacheWrite1h` is a part of `cacheWrite`. */
  export interface Usage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h?: number;
  }
  export type Part = { type: 'text'; text: string } | { type: 'thinking'; thinking: string } | { type: 'toolCall'; id: string; name: string } | { type: 'image' };
  export interface UserMessage {
    role: 'user';
    content: string | Part[];
    timestamp: number;
  }
  export interface AssistantMessage {
    role: 'assistant';
    content: Part[];
    model: string;
    responseModel?: string;
    thinkingLevel?: string;
    usage: Usage;
    stopReason: string;
    errorMessage?: string;
    rawStopReason?: string;
    timestamp: number;
    durationMs?: number;
  }
  export interface ToolResultMessage {
    role: 'toolResult';
    content: Part[];
    usage?: Usage;
    timestamp: number;
  }
  /** Pi's other messages (a system message, src/core/messages.ts's custom ones): none is read. */
  export interface OtherMessage {
    role: 'system' | 'custom' | 'bashExecution' | 'branchSummary' | 'compactionSummary';
    timestamp: number;
  }
  export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage | OtherMessage;

  /** session-manager.ts:56-196: every entry has an id and an ISO time; only these fields are read. */
  interface EntryBase {
    id: string;
    timestamp: string;
  }
  export type SessionEntry = EntryBase &
    (
      | { type: 'message'; message: AgentMessage }
      | { type: 'model_change'; modelId: string }
      | { type: 'usage'; model: string; usage: Usage }
      | { type: 'compaction' | 'branch_summary'; usage?: Usage }
      | { type: 'thinking_level_change' | 'custom' | 'custom_message' | 'context_edit' | 'label' | 'session_info' }
    );
  export interface ReadonlySessionManager {
    getSessionId(): string;
    getLeafId(): string | null;
    getHeader(): { timestamp: string } | null;
    getEntries(): SessionEntry[];
    getSessionName(): string | undefined;
  }

  export interface ExtensionContext {
    mode: 'tui' | 'rpc' | 'json' | 'print';
    cwd: string;
    sessionManager: ReadonlySessionManager;
    model: { id: string; reasoning: boolean } | undefined;
    thinkingLevel?: string;
    isIdle(): boolean;
    signal: AbortSignal | undefined;
    getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  }

  type Reason = 'manual' | 'threshold' | 'overflow';
  type UIPrompt = { kind: 'select' | 'confirm' | 'input' | 'editor' | 'custom'; title?: string };
  /** The handler's result is never used: the reporter returns nothing from any handler. */
  type On<E> = (event: E, ctx: ExtensionContext) => void | Promise<void>;
  export interface ExtensionAPI {
    on(event: 'session_start', handler: On<{ reason: 'startup' | 'reload' | 'new' | 'resume' | 'fork' }>): () => void;
    on(event: 'session_shutdown', handler: On<{ reason: 'quit' | 'reload' | 'new' | 'resume' | 'fork' }>): () => void;
    on(event: 'session_tree' | 'agent_start' | 'session_before_compact', handler: On<unknown>): () => void;
    on(event: 'session_compact', handler: On<{ compactionEntry: { id: string; tokensBefore: number }; reason: Reason }>): () => void;
    on(event: 'session_compact_failed', handler: On<{ errorMessage?: string; aborted: boolean }>): () => void;
    on(event: 'agent_settled', handler: On<{ aborted: boolean }>): () => void;
    on(event: 'ui_prompt_start' | 'ui_prompt_end', handler: On<UIPrompt>): () => void;
    on(event: 'message_end', handler: On<{ message: AgentMessage }>): () => void;
    on(event: 'tool_execution_start', handler: On<{ toolCallId: string; toolName: string; args: unknown; parentToolCallId?: string }>): () => void;
    on(
      event: 'tool_execution_end',
      handler: On<{ toolCallId: string; toolName: string; result: { content?: Part[]; structuredContent?: unknown }; isError: boolean; durationMs?: number; parentToolCallId?: string }>,
    ): () => void;
  }
}
