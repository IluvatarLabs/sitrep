// Unit tests for Antigravity SessionSnapshot -> SITREP Report / ActivityEvent[] / TraceRow[] mapping.
// Every generated Report is validated against the server's real `validateReport()` contract.
import { describe, expect, it } from 'vitest';
import { MAIN_LOOP, validateReport, type MachineInfo } from '../../server/src/fleet/protocol.js';
import { mapSession, type MapMeta } from './mapping.js';
import { parseTranscript, type SessionSnapshot } from './reader.js';

const MACHINE: MachineInfo = { name: 'devbox-01', id: 'abcdef012345', os: 'macOS 26.1' };
const NOW = Date.parse('2026-12-04T18:05:00Z');

function baseMeta(overrides: Partial<MapMeta> = {}): MapMeta {
  return {
    version: '0.5.2',
    engineVersion: '1.5.24',
    machine: MACHINE,
    capture: 'full',
    activityFeed: true,
    watched: [MAIN_LOOP],
    git: null,
    now: NOW,
    ...overrides,
  };
}

describe('mapSession', () => {
  it('maps a live session with subagents, plan, usage, events, and trace rows into a valid SITREP Report', () => {
    const rootTranscript = parseTranscript(
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-04T18:00:00Z', content: 'Refactor queue worker' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-04T18:00:05Z',
          model: 'gemini-2.5-pro-xhigh',
          input_tokens: 10000,
          cache_read_tokens: 5000,
          output_tokens: 500,
          thinking: 'Planning queue refactor.',
          tool_calls: [
            { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Audit queue.ts', status: 'done' }, { title: 'Write tests', status: 'in_progress' }]) } },
            { name: 'edit_file', args: { Path: '"/home/dev/payments-api/src/queue.ts"' } },
          ],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T18:00:06Z', content: 'Steps updated' }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', created_at: '2026-12-04T18:00:07Z', content: 'Edited file' }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T18:00:10Z', model: 'gemini-2.5-pro-xhigh', input_tokens: 12000, cache_read_tokens: 15000, output_tokens: 300, content: 'Working on tests next.' }),
      ].join('\n'),
      'full',
    );

    const subTranscript = parseTranscript(
      [
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-04T18:00:12Z', content: 'Find every caller of enqueue()' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-04T18:00:15Z',
          model: 'gemini-2.5-flash-low',
          input_tokens: 4000,
          cache_read_tokens: 1000,
          output_tokens: 200,
          content: 'Found 4 callers.',
          tool_calls: [{ name: 'read_file', args: { Path: '"/home/dev/payments-api/src/worker.ts"' } }],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'ERROR', error: 'file does not exist', created_at: '2026-12-04T18:00:16Z', content: 'Encountered error: file does not exist' }),
      ].join('\n'),
      'full',
    );

    const snapshot: SessionSnapshot = {
      summary: {
        conversationId: 'aaaa1111-1111-4111-8111-111111111111',
        title: 'Refactor Queue Worker',
        preview: '',
        stepCount: 5,
        lastModifiedAt: Date.parse('2026-12-04T18:00:16Z'),
        workspaceUris: ['file:///home/dev/payments-api'],
        cwd: '/home/dev/payments-api',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        source: '',
        projectId: 'default-cli-project',
        agentName: '',
        parentConversationId: '',
        nestingDepth: 0,
        notFullyIdle: true,
        killed: false,
        lastUserInputAt: Date.parse('2026-12-04T18:00:00Z'),
        appDataDir: 'antigravity-cli',
        fromIdeFallback: false,
      },
      active: true,
      surface: 'poly',
      transcript: rootTranscript,
      subagents: [
        {
          id: 'bbbb2222-2222-4222-8222-222222222222',
          parentId: 'aaaa1111-1111-4111-8111-111111111111',
          descriptor: {
            conversationId: 'bbbb2222-2222-4222-8222-222222222222',
            typeName: 'research',
            role: 'Queue Researcher',
            state: 'SUBAGENT_STATE_ALIVE',
            spawnStepIndex: 1,
            workspaceUris: ['file:///home/dev/payments-api'],
          },
          summary: {
            conversationId: 'bbbb2222-2222-4222-8222-222222222222',
            title: '',
            preview: '',
            stepCount: 3,
            lastModifiedAt: Date.parse('2026-12-04T18:00:16Z'),
            workspaceUris: ['file:///home/dev/payments-api'],
            cwd: '/home/dev/payments-api',
            status: 'CASCADE_RUN_STATUS_IDLE',
            source: '',
            projectId: 'default-cli-project',
            agentName: 'research',
            parentConversationId: 'aaaa1111-1111-4111-8111-111111111111',
            nestingDepth: 1,
            notFullyIdle: false,
            killed: false,
            lastUserInputAt: null,
            appDataDir: 'antigravity-cli',
            fromIdeFallback: false,
          },
          transcript: subTranscript,
        },
      ],
    };

    const mapped = mapSession(snapshot, baseMeta());
    const fullReport = {
      ...mapped.report,
      events: mapped.events,
      rows: mapped.rows.map(({ raw, ...row }) => ({ ...row, ...(raw ? { text: raw } : {}) })),
    };

    const checked = validateReport(fullReport);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    expect(checked.report.provider).toBe('antigravity');
    expect(checked.report.reporter).toMatchObject({ name: 'antigravity-reporter', hostSurface: 'poly', engineVersion: '1.5.24' });
    expect(checked.report.session.status).toBe('running');
    expect(checked.report.session.model).toBe('gemini-2.5-pro');
    expect(checked.report.session.effort).toBe('xhigh');
    expect(checked.report.session.plan?.source).toBe('antigravity-plan');
    expect(checked.report.session.activity?.length).toBeGreaterThan(0);

    // Session usageByModel aggregates BOTH root (pro) and subagent (flash) with stripped effort suffixes.
    expect(checked.report.session.usageByModel?.map((u) => u.model).sort()).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    expect(checked.report.agents).toHaveLength(1);
    expect(checked.report.agents[0]).toMatchObject({
      id: 'bbbb2222-2222-4222-8222-222222222222',
      parentId: null,
      type: 'research',
      name: 'Queue Researcher',
      model: 'gemini-2.5-flash',
      effort: 'low',
      status: 'done',
      toolFailures: 1,
    });

    // Events include edit (for collision detection) and deterministic spawn ID (without mutable startedAt).
    expect(checked.report.events.some((e) => e.kind === 'edit' && e.data?.path === '/home/dev/payments-api/src/queue.ts')).toBe(true);
    const spawnEvt = checked.report.events.find((e) => e.kind === 'spawn');
    expect(spawnEvt?.id).toBe('aaaa1111-1111-4111-8111-111111111111:bbbb2222-2222-4222-8222-222222222222:spawn');

    // Rows include turn, requests, and tool calls with errorHash on the failed subagent tool.
    expect(checked.report.rows?.some((r) => r.kind === 'turn' && r.agentId === null)).toBe(true);
    expect(checked.report.rows?.some((r) => r.kind === 'tool' && r.agentId === 'bbbb2222-2222-4222-8222-222222222222' && r.outcome === 'failed' && r.errorHash !== null)).toBe(true);
  });

  it('maps idle, inactive, killed, and model-error states accurately', () => {
    const mk = (overrides: Partial<SessionSnapshot['summary']>, active: boolean, transcript: SessionSnapshot['transcript'] = null): SessionSnapshot => ({
      summary: {
        conversationId: 'cccc3333-3333-4333-8333-333333333333',
        title: 'State checks',
        preview: '',
        stepCount: 2,
        lastModifiedAt: NOW - 10_000,
        workspaceUris: ['file:///home/dev/repo'],
        cwd: '/home/dev/repo',
        status: 'CASCADE_RUN_STATUS_IDLE',
        source: '',
        projectId: '',
        agentName: '',
        parentConversationId: '',
        nestingDepth: 0,
        notFullyIdle: false,
        killed: false,
        lastUserInputAt: NOW - 20_000,
        appDataDir: 'antigravity-cli',
        fromIdeFallback: false,
        ...overrides,
      },
      active,
      surface: 'terminal',
      transcript,
      subagents: [],
    });

    const idle = mapSession(mk({}, true), baseMeta());
    expect(idle.report.session.status).toBe('waiting');
    expect(idle.report.session.waitReason).toBe('idle');
    expect(idle.report.session.usageByModel).toBeUndefined();
    expect(validateReport(idle.report).ok).toBe(true);

    const inactive = mapSession(mk({}, false), baseMeta());
    expect(inactive.report.session.status).toBe('done');
    expect(inactive.report.session.endReason).toBe('inactive');
    expect(validateReport(inactive.report).ok).toBe(true);

    const killed = mapSession(mk({ killed: true }, false), baseMeta());
    expect(killed.report.session.status).toBe('done');
    expect(killed.report.session.endReason).toBe('killed');
    expect(validateReport(killed.report).ok).toBe(true);

    const errTranscript = parseTranscript(
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'ERROR', error: 'resource_exhausted', created_at: '2026-12-04T18:04:50Z', model: 'gemini-2.5-pro-high' }),
      'trace',
    );
    const errored = mapSession(mk({}, true, errTranscript), baseMeta({ capture: 'trace' }));
    expect(errored.events.some((e) => e.kind === 'fail' && e.data?.category === 'resource_exhausted')).toBe(true);
    expect(validateReport({ ...errored.report, events: errored.events }).ok).toBe(true);
  });

  it('omits usageByModel when transcripts are missing and keeps spawn event IDs stable as startedAt shifts', () => {
    const baseSub = (id: string, lastModifiedAt: number, transcript: SessionSnapshot['transcript'] = null) => ({
      id,
      parentId: 'dddd4444-4444-4444-8444-444444444444',
      descriptor: {
        conversationId: id,
        typeName: 'research',
        role: 'Explorer',
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 1,
        workspaceUris: ['file:///home/dev/repo'],
      },
      summary: {
        conversationId: id,
        title: '',
        preview: '',
        stepCount: 0,
        lastModifiedAt,
        workspaceUris: ['file:///home/dev/repo'],
        cwd: '/home/dev/repo',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        source: '',
        projectId: '',
        agentName: 'research',
        parentConversationId: 'dddd4444-4444-4444-8444-444444444444',
        nestingDepth: 1,
        notFullyIdle: false,
        killed: false,
        lastUserInputAt: null,
        appDataDir: 'antigravity-cli',
        fromIdeFallback: false,
      },
      transcript,
    });

    const mkSnap = (subagents: SessionSnapshot['subagents']): SessionSnapshot => ({
      summary: {
        conversationId: 'dddd4444-4444-4444-8444-444444444444',
        title: 'No transcript yet',
        preview: '',
        stepCount: 1,
        lastModifiedAt: NOW - 5_000,
        workspaceUris: ['file:///home/dev/repo'],
        cwd: '/home/dev/repo',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        source: '',
        projectId: '',
        agentName: '',
        parentConversationId: '',
        nestingDepth: 0,
        notFullyIdle: true,
        killed: false,
        lastUserInputAt: NOW - 10_000,
        appDataDir: 'antigravity-cli',
        fromIdeFallback: false,
      },
      active: true,
      surface: 'terminal',
      transcript: null,
      subagents,
    });

    // Neither root nor subagent has a transcript -> usageByModel omitted on both session and agent.
    const first = mapSession(mkSnap([baseSub('eeee5555-5555-4555-8555-555555555555', NOW - 4_000)]), baseMeta());
    expect('usageByModel' in first.report.session).toBe(false);
    expect('usageByModel' in (first.report.agents[0] ?? {})).toBe(false);
    expect(validateReport({ ...first.report, events: first.events }).ok).toBe(true);

    // Subagent's fallback startedAt shifts as DB lastModifiedAt updates -> spawn event ID stays identical.
    const shifted = mapSession(mkSnap([baseSub('eeee5555-5555-4555-8555-555555555555', NOW - 1_000)]), baseMeta());
    expect(shifted.events.find((e) => e.kind === 'spawn')?.id).toBe(first.events.find((e) => e.kind === 'spawn')?.id);

    // Once a subagent has a transcript, session usageByModel is present while a transcript-less sibling still omits its own.
    const subT = parseTranscript(
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-04T18:04:55Z', model: 'gemini-2.5-flash-medium', input_tokens: 300, output_tokens: 50 }),
      'trace',
    );
    const mixed = mapSession(
      mkSnap([
        baseSub('eeee5555-5555-4555-8555-555555555555', NOW - 1_000, subT),
        baseSub('ffff6666-6666-4666-8666-666666666666', NOW - 500, null),
      ]),
      baseMeta(),
    );
    expect(mixed.report.session.usageByModel).toHaveLength(1);
    expect(mixed.report.session.usageByModel?.[0]?.model).toBe('gemini-2.5-flash');
    expect(mixed.report.agents.find((a) => a.id === 'eeee5555-5555-4555-8555-555555555555')?.usageByModel).toHaveLength(1);
    expect('usageByModel' in (mixed.report.agents.find((a) => a.id === 'ffff6666-6666-4666-8666-666666666666') ?? {})).toBe(false);
    expect(validateReport({ ...mixed.report, events: mixed.events }).ok).toBe(true);
  });
});
