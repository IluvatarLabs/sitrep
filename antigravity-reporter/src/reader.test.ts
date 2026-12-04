// Unit tests for AntigravityReader, transcript.jsonl parser, subagent discovery, IDE fallback, Poly surface detection,
// mtime/size cache, and missing-directory resilience, all on synthetic fixtures in a temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { readConfig } from './config.js';
import {
  AntigravityReader,
  cleanPromptText,
  effortFromModel,
  isSystemHookMessage,
  parseTimestamp,
  parseTranscript,
  parseWorkspaceUris,
  splitModelEffort,
  summarizeAntigravityCall,
  unwrapToolArgs,
} from './reader.js';

const { DatabaseSync: SqliteDatabase } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitrep-agy-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSummaryDb(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteDatabase(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle NUMERIC NOT NULL DEFAULT 0,
      killed NUMERIC NOT NULL DEFAULT 0,
      last_user_input_time DATETIME NOT NULL,
      last_user_input_step_index INTEGER NOT NULL DEFAULT -1,
      app_data_dir TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  return db;
}

describe('pure reader helpers', () => {
  it('parses SQLite datetime strings, ISO timestamps, and sentinel zero dates', () => {
    expect(parseTimestamp('2026-12-04 18:18:31.500000+00:00')).toBe(Date.parse('2026-12-04T18:18:31.500Z'));
    expect(parseTimestamp('2026-12-04T18:18:31Z')).toBe(Date.parse('2026-12-04T18:18:31Z'));
    expect(parseTimestamp('0001-01-01 00:00:00+00:00')).toBeNull();
    expect(parseTimestamp('')).toBeNull();
  });

  it('decodes file:// workspace_uris including percent-encoded spaces', () => {
    const parsed = parseWorkspaceUris('["file:///home/dev/my%20project","file:///home/dev/other"]');
    expect(parsed.cwd).toBe('/home/dev/my project');
    expect(parsed.uris).toHaveLength(2);
    expect(parseWorkspaceUris('not-json').cwd).toBe('');
  });

  it('splits effort suffixes from Antigravity model IDs and unwraps JSON-stringified tool args', () => {
    expect(splitModelEffort('gemini-2.5-pro-xhigh')).toEqual({ model: 'gemini-2.5-pro', effort: 'xhigh' });
    expect(splitModelEffort('gemini-2.5-flash-medium')).toEqual({ model: 'gemini-2.5-flash', effort: 'medium' });
    expect(splitModelEffort('gemini-2.5-flash-lite')).toEqual({ model: 'gemini-2.5-flash-lite', effort: null });
    expect(effortFromModel('gemini-2.5-pro-xhigh')).toBe('xhigh');
    expect(effortFromModel('gemini-2.5-flash-medium')).toBe('medium');
    expect(effortFromModel('gemini-2.5-flash-lite')).toBeNull();
    expect(unwrapToolArgs({ Path: '"/home/dev/app.ts"', StartLine: '10', Flag: 'true' })).toEqual({
      Path: '/home/dev/app.ts',
      StartLine: 10,
      Flag: true,
    });
  });

  it('strips USER_REQUEST, poly-note, and SYSTEM_MESSAGE wrappers and filters SessionStart / SYSTEM_SDK hook boilerplate', () => {
    expect(cleanPromptText('<USER_REQUEST>\n<poly-note>\nContext note\n</poly-note>\nFix the retry bug\n</USER_REQUEST>')).toBe('Fix the retry bug');
    expect(cleanPromptText('The following is a <SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T00:00:00Z content=Inspect auth module\n</SYSTEM_MESSAGE>')).toBe('Inspect auth module');
    const sessionStartHook =
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\nLoad project guidelines\n</SYSTEM_MESSAGE>';
    expect(isSystemHookMessage('SYSTEM_SDK', 'anything')).toBe(true);
    expect(isSystemHookMessage('SYSTEM', sessionStartHook)).toBe(true);
    expect(isSystemHookMessage('SYSTEM', 'The following is a <SYSTEM_MESSAGE>\nInternal notice\n</SYSTEM_MESSAGE>')).toBe(true);
    expect(isSystemHookMessage('SYSTEM', 'The following is a <SYSTEM_MESSAGE>\n[Message] content=Real task\n</SYSTEM_MESSAGE>')).toBe(false);
    expect(cleanPromptText(sessionStartHook)).toBe('');
  });

  it('reads config with ANTIGRAVITY_REPORTER_* override and CODEX_REPORTER_* fallback', () => {
    const cfg = readConfig(
      {
        CODEX_REPORTER_SERVER_URL: 'http://127.0.0.1:8000',
        CODEX_REPORTER_TOKEN: 'shared-secret',
        ANTIGRAVITY_REPORTER_CAPTURE: 'full',
        POLY_DATA: '~/custom-poly',
      },
      '/home/dev',
    );
    expect(cfg.serverUrl).toBe('http://127.0.0.1:8000');
    expect(cfg.token).toBe('shared-secret');
    expect(cfg.capture).toBe('full');
    expect(cfg.polyDir).toBe('/home/dev/custom-poly');
    expect(() => readConfig({ ANTIGRAVITY_REPORTER_CAPTURE: 'bogus' }, '/home/dev')).toThrow();
  });
});

describe('parseTranscript', () => {
  it('parses turns, model requests, token totals, tool calls, plan steps, edits, checkpoints, and errors', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T10:00:00Z',
        content: '<USER_REQUEST>\nAdd exponential backoff\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T10:00:02Z',
        model: 'gemini-2.5-pro-xhigh',
        input_tokens: 12000,
        cache_read_tokens: 4000,
        output_tokens: 600,
        thinking: 'Checking retry module first.',
        tool_calls: [
          { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Read retry.ts', status: 'done' }, { title: 'Edit retry.ts', status: 'in_progress' }]) } },
          { name: 'edit_file', args: { Path: '"/home/dev/app/src/retry.ts"' } },
          { name: 'run_command', args: { CommandLine: '"npm test"' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:00:03Z',
        content: 'Created At: 2026-12-04T10:00:03Z\nCompleted At: 2026-12-04T10:00:04Z\nUpdated steps',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:00:04Z',
        content: 'Created At: 2026-12-04T10:00:04Z\nCompleted At: 2026-12-04T10:00:05Z\nApplied edit',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        error: 'permission check failed: user denied permission to run command',
        created_at: '2026-12-04T10:00:05Z',
        content: 'Created At: 2026-12-04T10:00:05Z\nCompleted At: 2026-12-04T10:00:06Z\nDenied',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-04T10:01:00Z',
        input_tokens: 5000,
        cache_read_tokens: 280000,
        output_tokens: 900,
        content: '# Resuming from a compaction',
      }),
      JSON.stringify({
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T10:01:05Z',
        model: 'gemini-2.5-pro-xhigh',
        input_tokens: 8000,
        cache_read_tokens: 20000,
        output_tokens: 400,
        content: 'All edits applied.',
      }),
      '{"truncated_json_being_written',
    ].join('\n');

    const parsed = parseTranscript(jsonl, 'full');
    expect(parsed.firstUserPrompt).toBe('Add exponential backoff');
    expect(parsed.lastAssistantText).toBe('All edits applied.');
    expect(parsed.model).toBe('gemini-2.5-pro');
    expect(parsed.effort).toBe('xhigh');
    expect(parsed.contextTokens).toBe(28000);
    expect(parsed.requests).toHaveLength(2);
    expect(parsed.requests[0]).toMatchObject({ model: 'gemini-2.5-pro', effort: 'xhigh' });
    expect(parsed.turns).toHaveLength(1);
    expect(parsed.turns[0]?.prompt).toContain('Add exponential backoff');
    expect(parsed.tools).toHaveLength(3);
    expect(parsed.tools[0]?.status).toBe('ok');
    expect(parsed.tools[1]?.status).toBe('ok');
    expect(parsed.tools[2]?.status).toBe('denied');
    expect(parsed.consecutiveToolFailures).toBe(1);
    expect(parsed.edits).toEqual([{ stepIndex: 1, toolIndex: 1, at: Date.parse('2026-12-04T10:00:02Z'), path: '/home/dev/app/src/retry.ts' }]);
    expect(parsed.blowouts).toHaveLength(1);
    expect(parsed.plan).toMatchObject({
      source: 'antigravity-plan',
      steps: [
        { id: 'step-1', text: 'Read retry.ts', state: 'done' },
        { id: 'step-2', text: 'Edit retry.ts', state: 'active' },
      ],
    });
    // Usage strips effort suffix from model ID and splits std vs long (> 272k prompt tokens).
    expect(parsed.usageByModel.every((u) => u.model === 'gemini-2.5-pro')).toBe(true);
    expect(parsed.usageByModel.find((u) => u.tier === 'std')?.tokens).toMatchObject({ input: 20000, output: 1000, cacheRead: 24000 });
    expect(parsed.usageByModel.find((u) => u.tier === 'long')?.tokens).toMatchObject({ input: 5000, output: 900, cacheRead: 280000 });
    expect(parsed.toolOpen).toBe(false);
  });

  it('skips SessionStart / SYSTEM_SDK hook messages before real subagent [Message] and root USER_INPUT prompts', () => {
    const subagentJsonl = [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM_SDK',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-04T10:00:00Z',
        content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\nEnv setup\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-04T10:00:01Z',
        content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T10:00:01Z sender=root content=Audit retry loop\n</SYSTEM_MESSAGE>',
      }),
    ].join('\n');
    const subParsed = parseTranscript(subagentJsonl, 'trace');
    expect(subParsed.firstSystemPrompt).toBe('Audit retry loop');
    expect(subParsed.turns).toHaveLength(0);

    const rootJsonl = [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM_SDK',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T10:00:00Z',
        content: 'The following is a <SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\nRules\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'SYSTEM',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T10:00:01Z',
        content: 'The following is a <SYSTEM_MESSAGE>\nBackground notice\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T10:00:02Z',
        content: '<USER_REQUEST>\nFix retry logic\n</USER_REQUEST>',
      }),
    ].join('\n');
    const rootParsed = parseTranscript(rootJsonl, 'full');
    expect(rootParsed.firstUserPrompt).toBe('Fix retry logic');
    expect(rootParsed.firstSystemPrompt).toBeNull();
    expect(rootParsed.turns).toHaveLength(1);
    expect(rootParsed.turns[0]?.stepIndex).toBe(2);
  });

  it('normalizes PascalCase tool args, maps CANCELED to failed, and keeps toolOpen true while a parallel sibling is RUNNING', () => {
    expect(summarizeAntigravityCall('run_command', { WaitMsBeforeAsync: 5000, CommandLine: 'npm test' })).toBe('run_command npm test');
    expect(summarizeAntigravityCall('read_file', { StartLine: 1, Path: '/home/dev/app.ts' })).toBe('read_file /home/dev/app.ts');
    expect(summarizeAntigravityCall('replace_file_content', { AllowMultiple: false, TargetFile: '/home/dev/worker.ts' })).toBe('replace_file_content /home/dev/worker.ts');

    const parallelRunning = [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T10:00:00Z',
        model: 'gemini-2.5-pro-high',
        tool_calls: [
          { name: 'run_command', args: { WaitMsBeforeAsync: '5000', CommandLine: '"npm test"' } },
          { name: 'read_file', args: { StartLine: '1', Path: '"/home/dev/app.ts"' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-04T10:00:01Z',
        content: 'Created At: 2026-12-04T10:00:01Z\nStill running',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:00:02Z',
        content: 'Created At: 2026-12-04T10:00:02Z\nCompleted At: 2026-12-04T10:00:02Z\nRead ok',
      }),
    ];

    const whileOpen = parseTranscript(parallelRunning.join('\n'), 'trace');
    expect(whileOpen.toolOpen).toBe(true);
    expect(whileOpen.activity[0]?.text).toBe('run_command npm test');
    expect(whileOpen.activity[1]?.text).toBe('read_file /home/dev/app.ts');

    const afterNextPlanner = parseTranscript(
      [
        ...parallelRunning,
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-04T10:00:10Z',
          model: 'gemini-2.5-pro-high',
          content: 'Done.',
        }),
      ].join('\n'),
      'trace',
    );
    expect(afterNextPlanner.toolOpen).toBe(false);

    const canceled = parseTranscript(
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-04T10:00:00Z',
          model: 'gemini-2.5-pro-high',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 60"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'CANCELED',
          created_at: '2026-12-04T10:00:05Z',
          content: 'Created At: 2026-12-04T10:00:05Z\nCompleted At: 2026-12-04T10:00:05Z\nCanceled by user',
        }),
      ].join('\n'),
      'trace',
    );
    expect(canceled.tools[0]?.status).toBe('failed');
    expect(canceled.consecutiveToolFailures).toBe(1);
    expect(canceled.activity[0]?.failed).toBe(true);
  });
});

describe('AntigravityReader', () => {
  it('returns empty without crashing when ~/.gemini/antigravity-cli does not exist', () => {
    const tmp = makeTmp();
    const reader = new AntigravityReader({
      cliDir: path.join(tmp, 'missing-cli'),
      ideDir: path.join(tmp, 'missing-ide'),
      polyDir: path.join(tmp, 'missing-poly'),
      capture: 'trace',
    });
    const now = Date.parse('2026-12-04T18:00:00Z');
    expect(reader.readSessions(now - 300_000, [], now - 300_000, now)).toEqual([]);
    reader.reset();
  });

  it('reads SQLite roots, nested subagents, IDE fallback, Poly surface, and caches transcripts by mtime+size', () => {
    const tmp = makeTmp();
    const cliDir = path.join(tmp, 'antigravity-cli');
    const ideDir = path.join(tmp, 'antigravity');
    const polyDir = path.join(tmp, 'poly');
    const db = createSummaryDb(path.join(cliDir, 'conversation_summaries.db'));

    const rootId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const ideDbId = '33333333-3333-4333-8333-333333333333';
    const ideFallbackId = '44444444-4444-4444-8444-444444444444';

    const insert = db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name,
       parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, app_data_dir)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      rootId,
      'Build Antigravity reporter',
      'Build Antigravity reporter',
      12,
      '2026-12-04 18:00:00.000000+00:00',
      '["file:///home/dev/sitrep"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'default-cli-project',
      '',
      '',
      0,
      1,
      0,
      '2026-12-04 17:58:00.000000+00:00',
      0,
      'antigravity-cli',
    );
    insert.run(
      childId,
      '',
      '',
      8,
      '2026-12-04 18:00:05.000000+00:00',
      '["file:///home/dev/sitrep"]',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      'default-cli-project',
      'research',
      rootId,
      1,
      1,
      0,
      '0001-01-01 00:00:00+00:00',
      -1,
      'antigravity-cli',
    );
    insert.run(
      ideDbId,
      'IDE workspace chat',
      '',
      4,
      '2026-12-04 17:59:30.000000+00:00',
      '["file:///home/dev/web-app"]',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      'ide-proj',
      '',
      '',
      0,
      0,
      0,
      '2026-12-04 17:59:00.000000+00:00',
      0,
      'antigravity',
    );
    db.close();

    // Root transcript + subagent descriptor + child transcript.
    const rootLog = path.join(cliDir, 'brain', rootId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(rootLog), { recursive: true });
    fs.writeFileSync(
      rootLog,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T17:58:00Z', content: 'Implement reporter' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T17:58:05Z', model: 'gemini-2.5-pro-xhigh', input_tokens: 1000, cache_read_tokens: 200, output_tokens: 150 }),
      ].join('\n'),
    );

    const subJson = path.join(cliDir, 'brain', rootId, '.system_generated', 'subagents', `${childId}.json`);
    fs.mkdirSync(path.dirname(subJson), { recursive: true });
    fs.writeFileSync(
      subJson,
      JSON.stringify({
        conversationId: childId,
        subagentDescriptor: { typeName: 'research', role: 'Schema Explorer' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 1,
        workspaceUris: ['file:///home/dev/sitrep'],
      }),
    );

    const childLog = path.join(cliDir, 'brain', childId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(childLog), { recursive: true });
    fs.writeFileSync(
      childLog,
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T17:58:10Z', model: 'gemini-2.5-flash-low', input_tokens: 500, cache_read_tokens: 0, output_tokens: 80 }),
    );

    // IDE brain fallback directory (not in SQLite DB), plus a nested IDE subagent dir and non-session noise dirs.
    const ideSubId = '55555555-5555-4555-8555-555555555555';
    const fallbackDir = path.join(ideDir, 'brain', ideFallbackId);
    fs.mkdirSync(path.join(fallbackDir, '.system_generated', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(fallbackDir, 'task.md.metadata.json'), JSON.stringify({ summary: 'Desktop IDE task' }));
    fs.writeFileSync(
      path.join(fallbackDir, '.system_generated', 'subagents', `${ideSubId}.json`),
      JSON.stringify({ conversationId: ideSubId, subagentDescriptor: { typeName: 'research', role: 'IDE Helper' }, state: 'SUBAGENT_STATE_ALIVE' }),
    );
    const ideSubLog = path.join(ideDir, 'brain', ideSubId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(ideSubLog), { recursive: true });
    fs.writeFileSync(
      ideSubLog,
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T18:00:08Z', model: 'gemini-2.5-flash-low', input_tokens: 100, output_tokens: 20 }),
    );
    // Noise dirs under ideDir/brain that must be ignored.
    for (const noise of ['.hidden', 'tempmediaStorage', 'scratch-notes']) {
      const noiseDir = path.join(ideDir, 'brain', noise);
      fs.mkdirSync(noiseDir, { recursive: true });
      fs.writeFileSync(path.join(noiseDir, 'file.txt'), 'not a session');
    }
    const now = Date.parse('2026-12-04T18:00:10Z');
    fs.utimesSync(fallbackDir, now / 1000, now / 1000);
    fs.utimesSync(path.join(ideDir, 'brain', ideSubId), now / 1000, now / 1000);

    // Poly chat referencing rootId.
    const polyChat = path.join(polyDir, 'chats', 'chat-1.jsonl');
    fs.mkdirSync(path.dirname(polyChat), { recursive: true });
    fs.writeFileSync(
      polyChat,
      [
        JSON.stringify({ type: 'chat', id: 'chat-1', project: '/home/dev/sitrep', seq: 1 }),
        JSON.stringify({ type: 'session', turn: 't-1', agent: 'antigravity', id: rootId, seq: 2 }),
      ].join('\n'),
    );

    const reader = new AntigravityReader({ cliDir, ideDir, polyDir, capture: 'trace' });
    const firstPass = reader.readSessions(now - 300_000, [], now - 300_000, now);
    expect(firstPass.map((s) => s.summary.conversationId).sort()).toEqual([rootId, ideDbId, ideFallbackId].sort());

    const rootSnap = firstPass.find((s) => s.summary.conversationId === rootId)!;
    expect(rootSnap.surface).toBe('poly');
    expect(rootSnap.active).toBe(true);
    expect(rootSnap.subagents).toHaveLength(1);
    expect(rootSnap.subagents[0]?.descriptor?.role).toBe('Schema Explorer');
    expect(rootSnap.subagents[0]?.transcript?.model).toBe('gemini-2.5-flash');
    expect(rootSnap.subagents[0]?.transcript?.effort).toBe('low');

    const ideDbSnap = firstPass.find((s) => s.summary.conversationId === ideDbId)!;
    expect(ideDbSnap.surface).toBe('ide');

    const fallbackSnap = firstPass.find((s) => s.summary.conversationId === ideFallbackId)!;
    expect(fallbackSnap.surface).toBe('ide');
    expect(fallbackSnap.summary.title).toBe('Desktop IDE task');
    expect(fallbackSnap.summary.fromIdeFallback).toBe(true);
    expect(fallbackSnap.subagents.map((s) => s.id)).toEqual([ideSubId]);
    expect(fallbackSnap.subagents[0]?.descriptor?.role).toBe('IDE Helper');

    // Second pass reuses the exact same cached ParsedTranscript object reference when mtime + size are unchanged.
    const secondPass = reader.readSessions(now - 300_000, [], now - 300_000, now + 1000);
    const secondRoot = secondPass.find((s) => s.summary.conversationId === rootId)!;
    expect(secondRoot.transcript).toBe(rootSnap.transcript);
    expect(reader.transcriptCacheSize).toBe(3);

    reader.reset();
  });

  it('closes SQLite atomically if schema is incomplete on openDb and recovers once initialized', () => {
    const tmp = makeTmp();
    const cliDir = path.join(tmp, 'antigravity-cli');
    const dbPath = path.join(cliDir, 'conversation_summaries.db');
    fs.mkdirSync(cliDir, { recursive: true });
    // Empty SQLite file with no conversation_summaries table yet.
    const emptyDb = new SqliteDatabase(dbPath);
    emptyDb.close();

    const reader = new AntigravityReader({
      cliDir,
      ideDir: path.join(tmp, 'missing-ide'),
      polyDir: path.join(tmp, 'missing-poly'),
      capture: 'trace',
    });
    const now = Date.parse('2026-12-04T18:00:00Z');
    expect(() => reader.readSessions(now - 60_000, [], now - 60_000, now)).toThrow();

    // Now initialize the schema; the next pass opens cleanly without needing reset().
    const initialized = createSummaryDb(dbPath);
    initialized.close();
    expect(reader.readSessions(now - 60_000, [], now - 60_000, now)).toEqual([]);
    reader.reset();
  });
});
