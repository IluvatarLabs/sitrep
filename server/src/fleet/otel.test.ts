// An app's OpenTelemetry traces: a model request is priced with its cached tokens taken out of its input, once however often its
// export is resent or its app reports it twice; a failed tool call is a failed call with an issue, counted once in the run of failures; and a trace whose
// agent span alone names its conversation, arriving last, moves into that conversation with its rows and spend, counted once.
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { FleetDb, openDb, sessionKey } from './db.js';
import { Fleet } from './fleet.js';
import { Pricing } from './pricing.js';
import { createFleetRouter } from './routes.js';
import { parsePatch } from './settings.js';
import { protobuf } from './otel.js';
import { LIMITS, TOKEN_HEADER } from './protocol.js';
import { TEST_CONFIG } from './testing.js';

const SECRET = 'a-long-test-secret-for-the-traces-000000';
const T0 = 1_791_648_000_000;
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const nanos = (ms: number): string => (BigInt(ms) * 1_000_000n).toString();
const kv = (key: string, v: string | number) => ({ key, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } });
const span = (spanId: string, parent: string | null, attrs: [string, string | number][], error = false) => ({
  traceId: TRACE, spanId, ...(parent ? { parentSpanId: parent } : {}), name: 'span', startTimeUnixNano: nanos(T0), endTimeUnixNano: nanos(T0 + 1000),
  attributes: attrs.map(([k, v]) => kv(k, v)), ...(error ? { status: { code: 2, message: 'HTTP 503 from the order service' } } : {}),
});
const exportOf = (...spans: unknown[]) => ({ resourceSpans: [{ resource: { attributes: [kv('service.name', 'Support Bot'), kv('host.name', 'app-host')] }, scopeSpans: [{ spans }] }] });

describe('OpenTelemetry traces', () => {
  it('prices each model request once without its cached input, counts a failed tool call once, and moves a trace into the conversation its agent span names', async () => {
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, new Pricing({ 'model-x': { label: 'X', std: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5, cacheWrite1h: 4 } } }), () => T0 + 2000);
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const post = (body: object) => request(app).post('/api/fleet/v1/traces').set(TOKEN_HEADER, SECRET).send(body);
    // The model calls and the failed tool call end first; their agent span, the trace's root and the only span to name the
    // conversation (as opentelemetry-util-genai sets it), comes in a later export. Each model call is reported as Goose reports
    // one: a chat span with no cached-input field, holding a span of its own for the same response that has it: one request,
    // priced with its cache reads. The tool call holds its own failed execution step, which names the tool but no operation, as
    // Qwen Code's does: one call, one failure.
    const chat: [string, string | number][] = [['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.usage.input_tokens', 1200], ['gen_ai.usage.output_tokens', 40]];
    const cached = (response: string | null): [string, string | number][] => [...chat, ['gen_ai.usage.cache_read.input_tokens', 1000], ...(response ? [['gen_ai.response.id', response] as [string, string]] : [])];
    const calls = exportOf(
      span('00f067aa0ba902ba', '00f067aa0ba902b7', cached('resp-1')),
      span('00f067aa0ba902b7', 'b7ad6b7169203331', [...chat, ['gen_ai.response.id', 'resp-1']]),
      // Inside it too, a request that reports another response with the same figures: a request of its own, priced.
      span('00f067aa0ba902bb', '00f067aa0ba902b7', cached('resp-2')),
      // A provider that gives no response id (Goose's Bedrock, say): the same one request.
      span('00f067aa0ba902bd', '00f067aa0ba902bc', cached(null)),
      span('00f067aa0ba902bc', 'b7ad6b7169203331', chat),
      span('00f067aa0ba902b9', '00f067aa0ba902b8', [['gen_ai.tool.name', 'lookup_order']], true),
      span('00f067aa0ba902b8', 'b7ad6b7169203331', [['gen_ai.operation.name', 'execute_tool'], ['gen_ai.tool.name', 'lookup_order'], ['error.type', 'HTTPError']], true),
    );
    expect((await post(calls)).body).toEqual({});
    await post(calls); // The exporter resends it.
    expect(fleet.liveViews()).toEqual([expect.objectContaining({ nativeId: TRACE, status: 'running', toolFailures: 1 })]);
    await post(exportOf(span('b7ad6b7169203331', null, [['gen_ai.operation.name', 'invoke_agent'], ['gen_ai.agent.name', 'Support Agent'], ['gen_ai.conversation.id', 'conv-1']])));
    // Three requests, each 200 uncached × $2 + 1,000 cache reads × $0.50 + 40 × $10, per million: $0.0039, in the conversation alone.
    const views = fleet.liveViews();
    expect(views).toHaveLength(1);
    const [view] = views;
    expect(view).toMatchObject({ nativeId: 'conv-1', name: 'Support Agent', provider: 'support-bot', status: 'waiting', waitReason: 'idle', toolFailures: 0, costUsd: expect.closeTo(0.0039, 9) });
    expect(view?.record).toMatchObject({ turns: 1, requests: 3, toolCalls: 1, knownCalls: 1, failedCalls: 1 });
    expect(fleet.kpis().costToday).toBeCloseTo(0.0039, 9);
    expect(fleet.rows(view!.id, {}).rows.find((r) => r.kind === 'turn')).toMatchObject({ t1: T0 + 1000, end: 'answer' });
    expect(fleet.issues('all', false, true).issues).toEqual([expect.objectContaining({ tool: 'lookup_order', calls: 1 })]);
    fleet.close();
  });

  it('reads gen_ai.response.finish_reasons as an array or string fallback and prices >200K Gemini spans at the long tier', async () => {
    const set = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
    const prices = new Pricing({ 'gemini-3.1-pro-preview': { label: 'G', std: set(2, 12), long: set(4, 18) }, 'claude-sonnet-4-6': { label: 'S', std: set(3, 15) } });
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => T0 + 2000);
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const post = (body: object) => request(app).post('/api/fleet/v1/traces').set(TOKEN_HEADER, SECRET).send(body);
    const rawSpan = (spanId: string, attributes: unknown[]) => ({
      traceId: TRACE, spanId, name: 'chat', startTimeUnixNano: nanos(T0), endTimeUnixNano: nanos(T0 + 500), attributes,
    });
    const res = await post(exportOf(
      // Goose encodes finish_reasons as a JSON-serialized string array; >200K Gemini prompt triggers long-tier pricing ($4/M).
      rawSpan('00f067aa0ba90301', [
        kv('gen_ai.operation.name', 'chat'), kv('gen_ai.response.model', 'gemini-3.1-pro-preview'),
        kv('gen_ai.usage.input_tokens', 250_000), kv('gen_ai.usage.output_tokens', 0),
        kv('gen_ai.response.finish_reasons', '["stop"]'),
      ]),
      // Standard OTel arrayValue.
      rawSpan('00f067aa0ba90302', [
        kv('gen_ai.operation.name', 'chat'), kv('gen_ai.response.model', 'claude-sonnet-4.6'),
        kv('gen_ai.usage.input_tokens', 1000), kv('gen_ai.usage.output_tokens', 100),
        { key: 'gen_ai.response.finish_reasons', value: { arrayValue: { values: [{ stringValue: 'tool_calls' }] } } },
      ]),
      // Bare string and empty JSON array fallbacks.
      rawSpan('00f067aa0ba90303', [kv('gen_ai.operation.name', 'chat'), kv('gen_ai.response.model', 'gemini-4-neon'), kv('gen_ai.response.finish_reasons', 'end_turn')]),
      rawSpan('00f067aa0ba90304', [kv('gen_ai.operation.name', 'chat'), kv('gen_ai.response.model', 'gemini-4-neon'), kv('gen_ai.response.finish_reasons', '[]')]),
    ));
    expect(res.status).toBe(200);
    const [view] = fleet.liveViews();
    expect(view).toBeDefined();
    const byId = new Map(fleet.rows(view!.id, {}).rows.map((r) => [r.id, r]));
    expect(byId.get('00f067aa0ba90301')?.stop).toBe('stop');
    expect(byId.get('00f067aa0ba90302')?.stop).toBe('tool_calls');
    expect(byId.get('00f067aa0ba90303')?.stop).toBe('end_turn');
    expect(byId.get('00f067aa0ba90304')?.stop).toBeNull();
    // 250k Gemini 3.1 Pro long input ($1.00) + 1k input ($0.003) + 100 output ($0.0015) on claude-sonnet-4.6 = $1.0045.
    expect(view?.costUsd).toBeCloseTo(1.0045, 6);
    fleet.close();
  });

  it('folds a retried request without response.id into its outer span when earlier attempts failed without tokens', async () => {
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, new Pricing({ 'model-x': { label: 'X', std: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5, cacheWrite1h: 4 } } }), () => T0 + 2000);
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const res = await request(app).post('/api/fleet/v1/traces').set(TOKEN_HEADER, SECRET).send(exportOf(
      // Failed first attempt (no response.id, no tokens) and succeeded retry (no response.id, with cache_read) inside one outer span.
      span('00f067aa0ba90402', '00f067aa0ba90401', [['gen_ai.operation.name', 'chat'], ['gen_ai.request.model', 'model-x'], ['error.type', 'RateLimitError']], true),
      span('00f067aa0ba90403', '00f067aa0ba90401', [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
        ['gen_ai.usage.input_tokens', 1200], ['gen_ai.usage.output_tokens', 40], ['gen_ai.usage.cache_read.input_tokens', 1000],
      ]),
      span('00f067aa0ba90401', null, [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
        ['gen_ai.usage.input_tokens', 1200], ['gen_ai.usage.output_tokens', 40],
      ]),
    ));
    expect(res.status).toBe(200);
    const [view] = fleet.liveViews();
    expect(view).toBeDefined();
    // Priced once: 200 uncached × $2 + 1,000 cache reads × $0.50 + 40 × $10 per million = $0.0013; failed attempt stays a tokenless request row.
    expect(view?.costUsd).toBeCloseTo(0.0013, 9);
    const rows = fleet.rows(view!.id, {}).rows.filter((r) => r.kind === 'request');
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === '00f067aa0ba90401')?.tokens).toEqual({ input: 200, output: 40, cacheRead: 1000, cacheWrite: 0 });
    expect(rows.find((r) => r.id === '00f067aa0ba90402')?.tokens).toBeNull();
    fleet.close();
  });

  it('prefers inner modern input_tokens/output_tokens over outer legacy prompt_tokens/completion_tokens when folding spans', async () => {
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, new Pricing({ 'model-x': { label: 'X', std: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5, cacheWrite1h: 4 } } }), () => T0 + 2000);
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const res = await request(app).post('/api/fleet/v1/traces').set(TOKEN_HEADER, SECRET).send(exportOf(
      span('00f067aa0ba90502', '00f067aa0ba90501', [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.response.id', 'resp-legacy'],
        ['gen_ai.usage.input_tokens', 1200], ['gen_ai.usage.output_tokens', 50], ['gen_ai.usage.cache_read.input_tokens', 1000],
      ]),
      span('00f067aa0ba90501', null, [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.response.id', 'resp-legacy'],
        ['gen_ai.usage.prompt_tokens', 200], ['gen_ai.usage.completion_tokens', 40],
      ]),
    ));
    expect(res.status).toBe(200);
    const [view] = fleet.liveViews();
    expect(view).toBeDefined();
    const rows = fleet.rows(view!.id, {}).rows.filter((r) => r.kind === 'request');
    expect(rows).toHaveLength(1);
    // Inner's 1200 input (200 uncached + 1000 cached) and 50 output win over outer's legacy prompt_tokens/completion_tokens.
    expect(rows[0]?.tokens).toEqual({ input: 200, output: 50, cacheRead: 1000, cacheWrite: 0 });
    expect(view?.costUsd).toBeCloseTo(0.0014, 9);
    fleet.close();
  });

  it('keeps OTel text capture off by default and rejects wildcard "*" or >64 services in settings', () => {
    expect(parsePatch({ otelCaptureServices: ['*'] })).toMatchObject({ path: '$.otelCaptureServices[0]' });
    expect(parsePatch({ otelCaptureServices: ['svc', ' * '] })).toMatchObject({ path: '$.otelCaptureServices[1]' });
    expect(parsePatch({ otelCaptureServices: Array.from({ length: 65 }, (_, i) => `svc-${String(i)}`) })).toMatchObject({ path: '$.otelCaptureServices' });
    expect(parsePatch({ otelCaptureServices: ['Support Bot', 'Support Bot', 'billing-api'] })).toEqual({ patch: { otelCaptureServices: ['Support Bot', 'billing-api'] } });
    expect(parsePatch({ otelCaptureServices: null })).toEqual({ patch: { otelCaptureServices: null } });
  });

  it('captures OTel attributes and protobuf span events only for opted-in services, fails closed without admin secret, and prevents cross-service folding leaks', async () => {
    const prices = new Pricing({ 'model-x': { label: 'X', std: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5, cacheWrite1h: 4 } } });
    // 1. Default off: even with admin secret, no text is stored.
    const defaultFleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => T0 + 2000);
    const defaultApp = express().use('/api/fleet', createFleetRouter(defaultFleet, { token: SECRET }));
    await request(defaultApp)
      .post('/api/fleet/v1/traces')
      .set(TOKEN_HEADER, SECRET)
      .send(exportOf(span('00f067aa0ba90601', null, [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
        ['gen_ai.usage.input_tokens', 50], ['gen_ai.usage.output_tokens', 10],
        ['gen_ai.prompt', 'do not store by default'], ['gen_ai.completion', 'secret answer'],
      ])));
    const [defaultView] = defaultFleet.liveViews();
    expect(defaultFleet.rows(defaultView!.id, {}).rows.every((r) => !r.kept)).toBe(true);
    expect(defaultFleet.keptText(defaultView!.id, { row: '00f067aa0ba90601' })).toEqual([]);
    defaultFleet.close();

    // 2. Fail-closed without admin secret (token: null): even when service is listed, no text is stored.
    const openFleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => T0 + 2000);
    openFleet.changeSettings({ otelCaptureServices: ['Support Bot'] });
    const openApp = express().use('/api/fleet', createFleetRouter(openFleet, { token: null }));
    await request(openApp)
      .post('/api/fleet/v1/traces')
      .send(exportOf(span('00f067aa0ba90602', null, [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
        ['gen_ai.usage.input_tokens', 50], ['gen_ai.usage.output_tokens', 10],
        ['gen_ai.prompt', 'fail closed without token'], ['gen_ai.completion', 'never kept'],
      ])));
    const [openView] = openFleet.liveViews();
    expect(openFleet.keptText(openView!.id, { row: '00f067aa0ba90602' })).toEqual([]);
    openFleet.close();

    // 3. Opted-in service vs non-opted-in service sharing one traceId (including parent/child folding!).
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => T0 + 2000);
    fleet.changeSettings({ otelCaptureServices: ['Support Bot'] });
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const crossServicePayload = {
      resourceSpans: [
        {
          resource: { attributes: [kv('service.name', 'Support Bot'), kv('host.name', 'app-host')] },
          scopeSpans: [{
            spans: [
              // Outer opted-in request span + tool span with args/result.
              {
                ...span('00f067aa0ba90610', null, [
                  ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.response.id', 'r-cross'],
                  ['gen_ai.usage.input_tokens', 80], ['gen_ai.usage.output_tokens', 20],
                  ['gen_ai.system_instructions', 'You are a concise assistant.'],
                  ['gen_ai.input.messages', JSON.stringify([{ role: 'user', content: 'Check order 42' }])],
                  ['gen_ai.output.messages', JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'Order 42 is shipped.' }] }])],
                ]),
              },
              {
                ...span('00f067aa0ba90611', '00f067aa0ba90610', [
                  ['gen_ai.operation.name', 'execute_tool'], ['gen_ai.tool.name', 'lookup_order'],
                  ['gen_ai.tool.call.arguments', '{"order_id":42}'], ['gen_ai.tool.call.result', '{"status":"shipped"}'],
                ]),
              },
            ],
          }],
        },
        {
          resource: { attributes: [kv('service.name', 'Internal Billing'), kv('host.name', 'app-host')] },
          scopeSpans: [{
            spans: [
              // Inner request span from non-opted-in service folded into outer, plus a standalone span from non-opted-in service.
              span('00f067aa0ba90612', '00f067aa0ba90610', [
                ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.response.id', 'r-cross'],
                ['gen_ai.prompt', 'BILLING_LEAK_PROMPT'], ['gen_ai.completion', 'BILLING_LEAK_COMPLETION'],
              ]),
              span('00f067aa0ba90613', '00f067aa0ba90610', [
                ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
                ['gen_ai.prompt', 'BILLING_STANDALONE_LEAK'], ['gen_ai.completion', 'BILLING_STANDALONE_COMPLETION'],
              ]),
            ],
          }],
        },
      ],
    };
    expect((await request(app).post('/api/fleet/v1/traces').set(TOKEN_HEADER, SECRET).send(crossServicePayload)).status).toBe(200);
    const [view] = fleet.liveViews();
    expect(view).toBeDefined();
    const reqTexts = fleet.keptText(view!.id, { row: '00f067aa0ba90610' });
    expect(reqTexts.find((t) => t.part === 'prompt')?.text).toContain('You are a concise assistant.');
    expect(reqTexts.find((t) => t.part === 'prompt')?.text).toContain('Check order 42');
    expect(reqTexts.find((t) => t.part === 'message')?.text).toBe('Order 42 is shipped.');
    const toolTexts = fleet.keptText(view!.id, { row: '00f067aa0ba90611' });
    expect(toolTexts.find((t) => t.part === 'input')?.text).toBe('{"order_id":42}');
    expect(toolTexts.find((t) => t.part === 'output')?.text).toBe('{"status":"shipped"}');
    // Non-opted-in service text must NEVER appear anywhere in DB or FTS5.
    expect(fleet.keptText(view!.id, { row: '00f067aa0ba90612' })).toEqual([]);
    expect(fleet.keptText(view!.id, { row: '00f067aa0ba90613' })).toEqual([]);
    expect(fleet.db.sessionsWithKept([view!.id], 'BILLING_LEAK_PROMPT')).toEqual([]);
    expect(fleet.db.sessionsWithKept([view!.id], 'BILLING_STANDALONE_LEAK')).toEqual([]);

    // 4. Strict exact raw service.name matching: normalized slugs ('support-bot'), fallback 'otel', and 32-char truncated slugs must NEVER match.
    fleet.changeSettings({ otelCaptureServices: ['support-bot', 'otel', 'a'.repeat(32)] });
    await request(app)
      .post('/api/fleet/v1/traces')
      .set(TOKEN_HEADER, SECRET)
      .send({
        resourceSpans: [
          {
            resource: { attributes: [kv('service.name', 'Support Bot'), kv('host.name', 'app-host')] },
            scopeSpans: [{ spans: [span('00f067aa0ba90614', null, [['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.prompt', 'SLUG_FALLBACK_MUST_NOT_CAPTURE']])] }],
          },
          {
            resource: { attributes: [kv('service.name', '12345'), kv('host.name', 'app-host')] },
            scopeSpans: [{ spans: [span('00f067aa0ba90615', null, [['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.prompt', 'OTEL_FALLBACK_MUST_NOT_CAPTURE']])] }],
          },
          {
            resource: { attributes: [kv('service.name', 'a'.repeat(40)), kv('host.name', 'app-host')] },
            scopeSpans: [{ spans: [span('00f067aa0ba90616', null, [['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.prompt', 'TRUNCATED_SLUG_MUST_NOT_CAPTURE']])] }],
          },
        ],
      });
    expect(fleet.keptText(view!.id, { row: '00f067aa0ba90614' })).toEqual([]);
    expect(fleet.keptText(view!.id, { row: '00f067aa0ba90615' })).toEqual([]);
    expect(fleet.keptText(view!.id, { row: '00f067aa0ba90616' })).toEqual([]);
    expect(fleet.db.sessionsWithKept([view!.id], 'SLUG_FALLBACK_MUST_NOT_CAPTURE')).toEqual([]);
    expect(fleet.db.sessionsWithKept([view!.id], 'OTEL_FALLBACK_MUST_NOT_CAPTURE')).toEqual([]);
    expect(fleet.db.sessionsWithKept([view!.id], 'TRUNCATED_SLUG_MUST_NOT_CAPTURE')).toEqual([]);

    // 5. Protobuf span events (field #11) with exact raw service.name consent ('Support Bot').
    fleet.changeSettings({ otelCaptureServices: ['Support Bot'] });
    const codec = await protobuf();
    const pbBody = Buffer.from(
      codec.request.encode(
        codec.request.fromObject({
          resourceSpans: [{
            resource: { attributes: [kv('service.name', 'Support Bot'), kv('host.name', 'app-host')] },
            scopeSpans: [{
              spans: [{
                traceId: Buffer.from('1af7651916cd43dd8448eb211c80319c', 'hex'),
                spanId: Buffer.from('00f067aa0ba90620', 'hex'),
                name: 'chat',
                startTimeUnixNano: nanos(T0),
                endTimeUnixNano: nanos(T0 + 500),
                attributes: [kv('gen_ai.operation.name', 'chat'), kv('gen_ai.response.model', 'model-x'), kv('gen_ai.conversation.id', 'conv-pb')],
                events: [
                  { timeUnixNano: nanos(T0 + 10), name: 'gen_ai.system.message', attributes: [kv('content', 'System event prompt')] },
                  { timeUnixNano: nanos(T0 + 20), name: 'gen_ai.user.message', attributes: [kv('content', 'User event question')] },
                  {
                    timeUnixNano: nanos(T0 + 30),
                    name: 'gen_ai.choice',
                    attributes: [{
                      key: 'message',
                      value: { kvlistValue: { values: [kv('role', 'assistant'), kv('content', 'Assistant choice reply')] } },
                    }],
                  },
                ],
              }],
            }],
          }],
        }),
      ).finish(),
    );
    const pbRes = await request(app).post('/api/fleet/v1/traces').set(TOKEN_HEADER, SECRET).set('Content-Type', 'application/x-protobuf').send(pbBody);
    expect(pbRes.status).toBe(200);
    const pbSid = sessionKey('conv-pb', view!.machine.id);
    const pbTexts = fleet.keptText(pbSid, { row: '00f067aa0ba90620' });
    expect(pbTexts.find((t) => t.part === 'prompt')?.text).toContain('System event prompt');
    expect(pbTexts.find((t) => t.part === 'prompt')?.text).toContain('User event question');
    expect(pbTexts.find((t) => t.part === 'message')?.text).toBe('Assistant choice reply');
    fleet.close();
  });

  it('redacts secrets and truncates oversized OTel text before storage and FTS5 indexing', async () => {
    const prices = new Pricing({ 'model-x': { label: 'X', std: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5, cacheWrite1h: 4 } } });
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => T0 + 2000);
    fleet.changeSettings({ otelCaptureServices: ['Support Bot'] });
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const fakeJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'secretSig12345'].join('.');
    const fakeTok = ['tok', '987654321'].join('');
    const dirtyPrompt = [
      `Auth: Bearer ${fakeJwt}`,
      `OpenAI: ${['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz1234'].join('-')}`,
      `GitHub: ${['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'].join('_')}`,
      `AWS: ${['AKIA', 'IOSFODNN7EXAMPLE'].join('')}`,
      `Slack: ${['xoxb', '1234567890', 'abcdefghijk'].join('-')}`,
      `SendGrid: ${['SG', '1234567890abcdef', 'fedcba0987654321'].join('.')}`,
      `Header: ${['x-api', 'key'].join('-')}: ${['live_header', 'secret_9988'].join('_')}`,
      `Cmd: ${['curl', '-u'].join(' ')} ${['deploy', 's3cr3tP4ss99'].join(':')} https://api.example.com`,
      `Creds: password=hunter2supersecret secret=myTopSecretValue token=${fakeTok}`,
      ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEpAIBAAKCAQEAtokenbody', '-----END RSA PRIVATE KEY-----'].join('\n'),
    ].join('\n');
    const hugeReply = `${'A'.repeat(25_000)} tail-should-be-cut`;
    const res = await request(app)
      .post('/api/fleet/v1/traces')
      .set(TOKEN_HEADER, SECRET)
      .send(exportOf(span('00f067aa0ba90701', null, [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
        ['gen_ai.usage.input_tokens', 100], ['gen_ai.usage.output_tokens', 20],
        ['gen_ai.prompt', dirtyPrompt], ['gen_ai.completion', hugeReply],
      ])));
    expect(res.status).toBe(200);
    const [view] = fleet.liveViews();
    const texts = fleet.keptText(view!.id, { row: '00f067aa0ba90701' });
    const storedPrompt = texts.find((t) => t.part === 'prompt')?.text ?? '';
    const storedReply = texts.find((t) => t.part === 'message')?.text ?? '';
    for (const secret of ['secretSig12345', 'abcdefghijklmnopqrstuvwxyz1234', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', 'AKIAIOSFODNN7EXAMPLE', 'xoxb-1234567890-abcdefghijk', 'fedcba0987654321', 'live_header_secret_9988', 's3cr3tP4ss99', 'hunter2supersecret', 'myTopSecretValue', 'tok987654321', 'MIIEpAIBAAKCAQEAtokenbody']) {
      expect(storedPrompt).not.toContain(secret);
      expect(fleet.db.sessionsWithKept([view!.id], secret)).toEqual([]);
    }
    expect(storedPrompt).toContain('[redacted]');
    expect(storedReply.length).toBeLessThanOrEqual(LIMITS.rowText);
    expect(storedReply).toContain('[cut off at 20000 characters]');
    expect(storedReply).not.toContain('tail-should-be-cut');

    // Oversized multi-role prompt (with JSON-escaped quotes and newlines) must stay valid JSON <= LIMITS.rowText preserving roles.
    const hugeEscapedUser = `${'"quoted\\line"\n'.repeat(2_000)}TAIL_MUST_BE_TRUNCATED`;
    const multiRes = await request(app)
      .post('/api/fleet/v1/traces')
      .set(TOKEN_HEADER, SECRET)
      .send(exportOf(span('00f067aa0ba90702', null, [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
        ['gen_ai.usage.input_tokens', 100], ['gen_ai.usage.output_tokens', 20],
        ['gen_ai.system_instructions', 'Be concise and accurate.'],
        ['gen_ai.input.messages', JSON.stringify([
          { role: 'user', content: hugeEscapedUser },
          { role: 'assistant', content: 'Intermediate reply.' },
          { role: 'user', content: 'Final follow-up question.' },
        ])],
      ])));
    expect(multiRes.status).toBe(200);
    const multiPrompt = fleet.keptText(view!.id, { row: '00f067aa0ba90702' }).find((t) => t.part === 'prompt')?.text ?? '';
    expect(multiPrompt.length).toBeLessThanOrEqual(LIMITS.rowText);
    const parsedMulti = JSON.parse(multiPrompt) as { role: string; content: string }[];
    expect(parsedMulti.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    // Short messages stay completely untouched; only the oversized user message is truncated cleanly.
    expect(parsedMulti[0]?.content).toBe('Be concise and accurate.');
    expect(parsedMulti[1]?.content).toContain('[cut off]');
    expect(parsedMulti[1]?.content).not.toContain('TAIL_MUST_BE_TRUNCATED');
    expect(parsedMulti[2]?.content).toBe('Intermediate reply.');
    expect(parsedMulti[3]?.content).toBe('Final follow-up question.');
    fleet.close();
  });

  it('atomically preserves captured row_texts, FTS5 search, kept flags and feedback when late gen_ai.conversation.id absorbs a trace session', async () => {
    const prices = new Pricing({ 'model-x': { label: 'X', std: { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 2.5, cacheWrite1h: 4 } } });
    const fleet = new Fleet(new FleetDb(openDb(':memory:')), TEST_CONFIG, prices, () => T0 + 2000);
    fleet.changeSettings({ otelCaptureServices: ['Support Bot'] });
    const app = express().use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    const post = (body: object) => request(app).post('/api/fleet/v1/traces').set(TOKEN_HEADER, SECRET).send(body);

    // Export 1: child chat & tool spans arrive BEFORE root span names gen_ai.conversation.id.
    await post(exportOf(
      span('00f067aa0ba90801', 'b7ad6b7169203331', [
        ['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'],
        ['gen_ai.usage.input_tokens', 100], ['gen_ai.usage.output_tokens', 20],
        ['gen_ai.prompt', 'Where is my refund?'], ['gen_ai.completion', 'Checking refund status now.'],
      ]),
      span('00f067aa0ba90802', 'b7ad6b7169203331', [
        ['gen_ai.operation.name', 'execute_tool'], ['gen_ai.tool.name', 'refund_lookup'],
        ['gen_ai.tool.call.arguments', '{"id":"rf-9"}'], ['gen_ai.tool.call.result', '{"state":"issued"}'],
      ]),
    ));
    const [beforeView] = fleet.liveViews();
    expect(beforeView?.nativeId).toBe(TRACE);
    // Owner leaves feedback on the trace-keyed session before absorption happens.
    fleet.db.addFeedback(beforeView!.id, { rowId: null, key: 'helpful', score: 1, value: 'true', comment: 'great', by: 'Admin', at: T0 + 1500 });
    expect(fleet.keptText(beforeView!.id, { row: '00f067aa0ba90801' }).find((t) => t.part === 'prompt')?.text).toBe('Where is my refund?');

    // Export 2: root invoke_agent span arrives naming gen_ai.conversation.id, absorbing the trace session.
    await post(exportOf(
      span('b7ad6b7169203331', null, [
        ['gen_ai.operation.name', 'invoke_agent'], ['gen_ai.agent.name', 'Support Agent'],
        ['gen_ai.conversation.id', 'conv-absorbed'],
      ]),
    ));
    const views = fleet.liveViews();
    expect(views).toHaveLength(1);
    const [afterView] = views;
    expect(afterView?.nativeId).toBe('conv-absorbed');
    expect(fleet.db.getSession(beforeView!.id)).toBeUndefined();
    // Captured text, kept flag, FTS5 index and feedback must all survive absorption intact.
    const reqRow = fleet.rows(afterView!.id, {}).rows.find((r) => r.id === '00f067aa0ba90801');
    expect(reqRow?.kept).toBe(true);
    expect(fleet.keptText(afterView!.id, { row: '00f067aa0ba90801' }).find((t) => t.part === 'prompt')?.text).toBe('Where is my refund?');
    expect(fleet.keptText(afterView!.id, { row: '00f067aa0ba90801' }).find((t) => t.part === 'message')?.text).toBe('Checking refund status now.');
    expect(fleet.keptText(afterView!.id, { row: '00f067aa0ba90802' }).find((t) => t.part === 'output')?.text).toBe('{"state":"issued"}');
    expect(fleet.db.sessionsWithKept([afterView!.id], 'refund')).toEqual([expect.objectContaining({ id: afterView!.id })]);
    expect(fleet.feedback(afterView!.id).feedback).toEqual([expect.objectContaining({ key: 'helpful', score: 1, value: 'true' })]);

    // Direct transferSessionData handles UNIQUE conflicts cleanly without losing target data.
    fleet.db.putRow('other-src', { id: '00f067aa0ba90801', kind: 'request', agentId: null, t0: T0, t1: T0 + 10, model: 'model-x', effort: null, tokens: null, stop: null, text: { prompt: 'older prompt', thinking: 'extra thought' } });
    fleet.db.transferSessionData('other-src', afterView!.id);
    expect(fleet.keptText(afterView!.id, { row: '00f067aa0ba90801' }).find((t) => t.part === 'prompt')?.text).toBe('Where is my refund?');
    expect(fleet.keptText(afterView!.id, { row: '00f067aa0ba90801' }).find((t) => t.part === 'thinking')?.text).toBe('extra thought');
    fleet.close();
  });
});
