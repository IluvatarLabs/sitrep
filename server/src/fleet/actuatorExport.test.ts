// Actuator-native JSONL exports (raw, actuator-sft, actuator-decision, actuator-router), fail-closed X-Sitrep-Token
// export auth, CSRF/cookie preservation on all other admin routes, and Cache-Control: no-store.
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { FleetDb, openDb, sessionKey } from './db.js';
import { Fleet } from './fleet.js';
import { Pricing } from './pricing.js';
import { createFleetRouter } from './routes.js';
import { TOKEN_HEADER, type Report } from './protocol.js';
import { fixture, TEST_CONFIG } from './testing.js';
import { localDay } from './days.js';

const SECRET = 'a-long-test-secret-for-actuator-export-0';
const RESPOND = { 'X-Sitrep-Respond': '1' };
const T0 = 1_791_648_000_000;

function endedReport(id: string, model: string | null, rows: NonNullable<Report['rows']>): Report {
  const r = fixture('codex');
  r.sentAt = T0 + 10_000;
  r.session.id = id;
  r.session.name = `Session ${id}`;
  r.session.status = 'done';
  r.session.endReason = 'quit';
  r.session.startedAt = T0;
  r.session.model = model;
  r.session.cwd = '/Users/dev/project';
  r.session.projectRoot = '/Users/dev/project';
  r.session.usageByModel = model
    ? [{ model, tier: 'std', tokens: { input: 1000, output: 200, cacheRead: 100, cacheWrite: 0, cacheWrite1h: 0 } }]
    : undefined;
  r.agents = [];
  r.events = [];
  r.rows = rows;
  return r;
}

function setup(token: string | null = SECRET) {
  const prices = new Pricing({
    'gpt-5-mini': { label: 'GPT-5 Mini', std: { input: 1, output: 4, cacheRead: 0.25, cacheWrite: 1, cacheWrite1h: 1 } },
    'claude-sonnet-4-6': { label: 'Sonnet 4.6', std: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 } },
  });
  const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => T0 + 20_000);
  const app = express().use('/api/fleet', createFleetRouter(fleet, { token }));
  const day = localDay(T0 + 20_000);
  return { fleet, app, day };
}

describe('Actuator export formats and fail-closed export auth', () => {
  it('exports all 4 formats (raw, actuator-sft, actuator-decision, actuator-router) with canonical shapes and rejects invalid format', async () => {
    const { fleet, app, day } = setup(SECRET);
    const machineId = fixture('codex').machine.id;

    // Session 1: full text (system + user + tool + assistant) + interleaved subagent rows (which MUST stay excluded from exported messages) + numeric score + boolean & categorical labels + comment-only feedback.
    const r1 = endedReport('s-full', 'gpt-5-mini', [
      { id: 't1', kind: 'turn', agentId: null, t0: T0, t1: T0 + 5000, end: 'answer', text: { prompt: JSON.stringify([{ role: 'system', content: 'Be helpful.' }, { role: 'user', content: 'Fix auth bug' }]) } },
      { id: 'sub-t1', kind: 'turn', agentId: 'a1', t0: T0 + 500, t1: T0 + 1500, end: 'answer', text: { prompt: 'Subagent internal prompt', message: 'Subagent internal reply' } },
      { id: 'sub-tool1', kind: 'tool', agentId: 'a1', t0: T0 + 700, t1: T0 + 900, tool: 'Grep', outcome: 'ok', exit: 0, callHash: '11112222', errorHash: null, text: { input: '{"pattern":"secret"}', output: 'subagent grep result' } },
      { id: 'tool1', kind: 'tool', agentId: null, t0: T0 + 1000, t1: T0 + 2000, tool: 'Bash', outcome: 'ok', exit: 0, callHash: 'abcd1234', errorHash: null, text: { input: '{"cmd":"npm test"}', output: 'All tests passed' } },
      { id: 'req1', kind: 'request', agentId: null, t0: T0 + 2500, t1: T0 + 4500, model: 'gpt-5-mini', effort: null, tokens: { input: 1000, output: 200, cacheRead: 100, cacheWrite: 0 }, stop: 'stop', text: { message: 'Fixed auth.ts and verified tests.' } },
    ]);
    // Session 2: kept text but missing model (must be included in SFT, omitted from router!).
    const r2 = endedReport('s-nomodel', null, [
      { id: 't2', kind: 'turn', agentId: null, t0: T0 + 100, t1: T0 + 3000, end: 'answer', text: { prompt: 'Summarize notes' } },
      { id: 'req2', kind: 'request', agentId: null, t0: T0 + 1000, t1: T0 + 2500, model: null, effort: null, tokens: null, stop: 'stop', text: { message: 'Summary ready.' } },
    ]);
    // Session 3: no kept text (must be skipped in all Actuator formats, kept in raw).
    const r3 = endedReport('s-notext', 'claude-sonnet-4-6', [
      { id: 't3', kind: 'turn', agentId: null, t0: T0 + 200, t1: T0 + 2000, end: 'answer' },
    ]);
    // Session 4: assistant/system-only with no user turn (kept in SFT, skipped in actuator-router).
    const r4 = endedReport('s-nouser', 'claude-sonnet-4-6', [
      { id: 't4', kind: 'turn', agentId: null, t0: T0 + 300, t1: T0 + 2200, end: 'answer', text: { prompt: JSON.stringify([{ role: 'system', content: 'System only.' }]), message: 'Unsolicited output.' } },
    ]);
    // Session 5: multi-turn session on another model (actuator-router keeps prefix through last user turn, strips trailing assistant/tool).
    const r5 = endedReport('s-multi', 'claude-sonnet-4-6', [
      {
        id: 't5',
        kind: 'turn',
        agentId: null,
        t0: T0 + 400,
        t1: T0 + 4000,
        end: 'answer',
        text: {
          prompt: JSON.stringify([
            { role: 'system', content: 'Be helpful.' },
            { role: 'user', content: 'First question' },
            { role: 'assistant', content: 'First answer' },
            { role: 'user', content: 'Second question' },
          ]),
          message: 'Second answer to strip',
        },
      },
      { id: 'tool5', kind: 'tool', agentId: null, t0: T0 + 3500, t1: T0 + 3800, tool: 'Bash', outcome: 'ok', exit: 0, callHash: 'ef567890', errorHash: null, text: { input: '{"cmd":"ls"}', output: 'index.ts' } },
    ]);
    for (const r of [r1, r2, r3, r4, r5]) fleet.ingest(r, 'Admin');
    const sid1 = sessionKey('s-full', machineId);
    const sid2 = sessionKey('s-nomodel', machineId);
    const sid5 = sessionKey('s-multi', machineId);
    fleet.db.addFeedback(sid1, { rowId: null, key: 'quality', score: 0.92, value: null, comment: null, by: 'Admin', at: T0 + 6000 });
    fleet.db.addFeedback(sid1, { rowId: null, key: 'safe', score: null, value: 'true', comment: null, by: 'Admin', at: T0 + 6100 });
    fleet.db.addFeedback(sid1, { rowId: null, key: 'route', score: null, value: 'billing', comment: null, by: 'Admin', at: T0 + 6200 });
    fleet.db.addFeedback(sid1, { rowId: null, key: 'empty_note', score: null, value: null, comment: 'comment only', by: 'Admin', at: T0 + 6300 });
    fleet.db.addFeedback(sid2, { rowId: null, key: 'label_only', score: null, value: 'false', comment: null, by: 'Admin', at: T0 + 6400 });
    fleet.db.addFeedback(sid5, { rowId: null, key: 'quality', score: 0.85, value: null, comment: null, by: 'Admin', at: T0 + 6500 });

    const getExport = (query: string) => request(app).get(`/api/fleet/admin/export?day=${day}${query}`).set(TOKEN_HEADER, SECRET);

    // 1. Default raw format: backward-compatible SITREP JSONL, Cache-Control: no-store, no CORS header.
    const rawRes = await getExport('');
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers['cache-control']).toBe('no-store');
    expect(rawRes.headers['access-control-allow-origin']).toBeUndefined();
    expect(rawRes.headers['content-disposition']).toContain(`sitrep-${day}.jsonl`);
    const rawLines = rawRes.text.trim().split('\n').map((l) => JSON.parse(l) as { type: string; id?: string });
    expect(rawLines.filter((l) => l.type === 'session')).toHaveLength(5);

    // 2. actuator-sft: includes sessions with kept text, skips s-notext; NO top-level `scores` (optional under metadata.scores).
    const sftRes = await getExport('&format=actuator-sft');
    expect(sftRes.status).toBe(200);
    expect(sftRes.headers['cache-control']).toBe('no-store');
    expect(sftRes.headers['content-disposition']).toContain(`sitrep-actuator-sft-${day}.jsonl`);
    const sftRows = sftRes.text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(sftRows).toHaveLength(4);
    for (const row of sftRows) expect(Object.hasOwn(row, 'scores')).toBe(false);
    const sft1 = sftRows.find((r) => (r.metadata as Record<string, unknown>).session_id === sid1)!;
    const sft2 = sftRows.find((r) => (r.metadata as Record<string, unknown>).session_id === sid2)!;
    expect(sft1).toEqual({
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Fix auth bug' },
        { role: 'assistant', content: '[tool_call: Bash] {"cmd":"npm test"}' },
        { role: 'tool', content: 'All tests passed' },
        { role: 'assistant', content: 'Fixed auth.ts and verified tests.' },
      ],
      metadata: {
        session_id: sid1,
        model: 'gpt-5-mini',
        provider: 'codex',
        project: '~/project',
        machine: fixture('codex').machine.name,
        end_reason: 'quit',
        scores: { quality: 0.92 },
      },
      metrics: {
        cost_usd: expect.any(Number),
        input_tokens: 1100,
        output_tokens: 200,
        duration_sec: expect.any(Number),
      },
    });
    // Non-numeric feedback must never appear in `metadata.scores`; sessions with no numeric feedback omit `metadata.scores`.
    expect(Object.keys((sft1.metadata as { scores: Record<string, unknown> }).scores)).toEqual(['quality']);
    expect(Object.hasOwn(sft2.metadata as Record<string, unknown>, 'scores')).toBe(false);

    // 3. actuator-router: omits s-nomodel, s-notext, and s-nouser; strips trailing assistant/tool turns to prompt prefix through last user turn.
    const routerRes = await getExport('&format=actuator-router');
    expect(routerRes.status).toBe(200);
    const routerRows = routerRes.text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(routerRows).toHaveLength(2);
    const router1 = routerRows.find((r) => (r.metadata as Record<string, unknown>).session_id === sid1)!;
    const router5 = routerRows.find((r) => (r.metadata as Record<string, unknown>).session_id === sid5)!;
    expect(router1).toEqual({
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Fix auth bug' },
      ],
      metadata: {
        model: 'gpt-5-mini',
        session_id: sid1,
        provider: 'codex',
        project: '~/project',
      },
      scores: { quality: 0.92 },
      metrics: {
        cost_usd: expect.any(Number),
        duration_sec: expect.any(Number),
      },
    });
    expect(router5.messages).toEqual([
      { role: 'system', content: 'Be helpful.' },
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Second question' },
    ]);

    // 4. actuator-decision: only non-null labeled feedback fields (bool/str/number) in expected_output.
    const decRes = await getExport('&format=actuator-decision');
    expect(decRes.status).toBe(200);
    const decRows = decRes.text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(decRows).toHaveLength(3);
    const dec1 = decRows.find((r) => r.session_id === sid1)!;
    expect(dec1).toEqual({
      state: { messages: sft1.messages },
      expected_output: { quality: 0.92, safe: true, route: 'billing' },
      session_id: sid1,
      metadata: { model: 'gpt-5-mini', provider: 'codex', project: '~/project' },
    });
    const dec2 = decRows.find((r) => r.session_id === sid2)!;
    expect(dec2.expected_output).toEqual({ label_only: false });

    // 5. Server-side ?limit=N caps exported sessions/rows across all formats and rejects invalid limits with 400.
    const rawLimited = await getExport('&limit=2');
    expect(rawLimited.status).toBe(200);
    const rawLimitedSessions = rawLimited.text.trim().split('\n').map((l) => JSON.parse(l) as { type: string }).filter((l) => l.type === 'session');
    expect(rawLimitedSessions).toHaveLength(2);

    const sftLimited = await getExport('&format=actuator-sft&limit=2');
    expect(sftLimited.status).toBe(200);
    expect(sftLimited.text.trim().split('\n')).toHaveLength(2);

    const routerLimited = await getExport('&format=actuator-router&limit=1');
    expect(routerLimited.status).toBe(200);
    expect(routerLimited.text.trim().split('\n')).toHaveLength(1);

    const decLimited = await getExport('&format=actuator-decision&limit=1');
    expect(decLimited.status).toBe(200);
    expect(decLimited.text.trim().split('\n')).toHaveLength(1);

    // Upper bound 100000 is accepted.
    expect((await getExport('&format=actuator-sft&limit=100000')).status).toBe(200);

    // Invalid limits return 400 at $.query.limit.
    for (const badLimit of ['&limit=0', '&limit=-1', '&limit=100001', '&limit=abc', '&limit=1.5', '&limit=1&limit=2']) {
      const res = await getExport(`&format=actuator-sft${badLimit}`);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false, path: '$.query.limit' });
    }

    // 6. Invalid format returns 400.
    const badRes = await getExport('&format=csv');
    expect(badRes.status).toBe(400);
    expect(badRes.body).toMatchObject({ ok: false, path: '$.query.format' });
    fleet.close();
  });

  it('enforces fail-closed auth without admin secret, rejects query tokens, and scopes X-Sitrep-Token strictly to GET /admin/export', async () => {
    // A. No admin secret configured (token === null): fail-closed on export with and without X-Sitrep-Token.
    const open = setup(null);
    expect((await request(open.app).get(`/api/fleet/admin/export?day=${open.day}`)).status).toBe(403);
    expect((await request(open.app).get(`/api/fleet/admin/export?day=${open.day}`).set(TOKEN_HEADER, 'anything')).status).toBe(403);
    open.fleet.close();

    // B. Admin secret configured: verify token scoping, query-string rejection, wrong-token 401, and cookie + CSRF preservation.
    const { fleet, app, day } = setup(SECRET);
    // Unauthenticated export -> 403.
    expect((await request(app).get(`/api/fleet/admin/export?day=${day}`)).status).toBe(403);
    // Query-string token NEVER accepted -> 403.
    expect((await request(app).get(`/api/fleet/admin/export?day=${day}&token=${SECRET}`)).status).toBe(403);
    // Wrong header token -> 401.
    expect((await request(app).get(`/api/fleet/admin/export?day=${day}`).set(TOKEN_HEADER, 'wrong-secret')).status).toBe(401);
    // Right header token -> 200 on GET /admin/export.
    expect((await request(app).get(`/api/fleet/admin/export?day=${day}`).set(TOKEN_HEADER, SECRET)).status).toBe(200);

    // X-Sitrep-Token must NOT authorize any other admin route!
    expect((await request(app).get('/api/fleet/admin/backup').set(TOKEN_HEADER, SECRET)).status).toBe(403);
    expect((await request(app).put('/api/fleet/admin/settings').set(TOKEN_HEADER, SECRET).set(RESPOND).send({ trace: false })).status).toBe(403);
    expect((await request(app).delete('/api/fleet/admin/sessions/missing').set(TOKEN_HEADER, SECRET).set(RESPOND)).status).toBe(403);

    // Browser cookie auth still works for export AND mutating admin routes (with CSRF header required on mutations).
    const browser = request.agent(app);
    expect((await browser.post('/api/fleet/respond/sign-in').set(RESPOND).send({ name: 'Admin', token: SECRET })).status).toBe(200);
    expect((await browser.get(`/api/fleet/admin/export?day=${day}&format=actuator-sft`)).status).toBe(200);
    // Missing CSRF header on mutation -> 403 even with valid cookie!
    expect((await browser.put('/api/fleet/admin/settings').send({ otelCaptureServices: ['Support Bot'] })).status).toBe(403);
    // With CSRF header -> 200 and persists otelCaptureServices!
    const putOk = await browser.put('/api/fleet/admin/settings').set(RESPOND).send({ otelCaptureServices: ['Support Bot'] });
    expect(putOk.status).toBe(200);
    expect(putOk.body.settings.otelCaptureServices).toEqual(['Support Bot']);
    // Wildcard '*' rejected with 400.
    expect((await browser.put('/api/fleet/admin/settings').set(RESPOND).send({ otelCaptureServices: ['*'] })).status).toBe(400);
    fleet.close();
  });

  it('streams opted-in OTel sessions end-to-end into actuator-sft JSONL with redacted messages and metrics', async () => {
    let now = T0;
    const prices = new Pricing({ 'gpt-5-mini': { label: 'GPT-5 Mini', std: { input: 1, output: 4, cacheRead: 0.25, cacheWrite: 1, cacheWrite1h: 1 } } });
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => now);
    fleet.changeSettings({ otelCaptureServices: ['Support Bot'] });
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const nanos = (ms: number): string => (BigInt(ms) * 1_000_000n).toString();
    const kv = (key: string, v: string | number) => ({ key, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } });
    const postRes = await request(app)
      .post('/api/fleet/v1/traces')
      .set(TOKEN_HEADER, SECRET)
      .send({
        resourceSpans: [{
          resource: { attributes: [kv('service.name', 'Support Bot'), kv('host.name', 'otel-box')] },
          scopeSpans: [{
            spans: [{
              traceId: '2af7651916cd43dd8448eb211c80319c',
              spanId: '00f067aa0ba90901',
              name: 'chat',
              startTimeUnixNano: nanos(T0),
              endTimeUnixNano: nanos(T0 + 1500),
              attributes: [
                kv('gen_ai.operation.name', 'chat'),
                kv('gen_ai.response.model', 'gpt-5-mini'),
                kv('gen_ai.conversation.id', 'otel-conv-1'),
                kv('gen_ai.usage.input_tokens', 500),
                kv('gen_ai.usage.output_tokens', 100),
                kv('gen_ai.system_instructions', 'You are a helpful support agent.'),
                kv('gen_ai.prompt', 'Reset password for token=supersecret123'),
                kv('gen_ai.completion', 'Done, I sent a reset link.'),
              ],
            }],
          }],
        }],
      });
    expect(postRes.status).toBe(200);
    // Advance clock past removeAfterMs so the observe-only OTel session moves to History.
    now = T0 + fleet.settings.lifecycle.removeAfterMs + 5000;
    fleet.sweep();
    const day = localDay(now);
    const exp = await request(app).get(`/api/fleet/admin/export?day=${day}&format=actuator-sft`).set(TOKEN_HEADER, SECRET);
    expect(exp.status).toBe(200);
    expect(exp.headers['cache-control']).toBe('no-store');
    const lines = exp.text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      messages: [
        { role: 'system', content: 'You are a helpful support agent.' },
        { role: 'user', content: 'Reset password for token=[redacted]' },
        { role: 'assistant', content: 'Done, I sent a reset link.' },
      ],
      metadata: {
        model: 'gpt-5-mini',
        provider: 'support-bot',
        machine: 'otel-box',
      },
      metrics: {
        input_tokens: 500,
        output_tokens: 100,
      },
    });
    expect(Object.hasOwn(lines[0]!, 'scores')).toBe(false);
    expect(exp.text).not.toContain('supersecret123');
    fleet.close();
  });
});
