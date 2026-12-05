// An app's OpenTelemetry traces: a model request is priced with its cached tokens taken out of its input, once however often its
// export is resent or its app reports it twice; a failed tool call is a failed call with an issue, counted once in the run of failures; and a trace whose
// agent span alone names its conversation, arriving last, moves into that conversation with its rows and spend, counted once.
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { FleetDb, openDb } from './db.js';
import { Fleet } from './fleet.js';
import { Pricing } from './pricing.js';
import { createFleetRouter } from './routes.js';
import { TOKEN_HEADER } from './protocol.js';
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
});
