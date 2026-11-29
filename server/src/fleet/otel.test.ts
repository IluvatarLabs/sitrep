// An app's OpenTelemetry traces: a model request is priced with its cached tokens taken out of its input, once however often its
// export is resent; a failed tool call is a failed call with an issue, counted once in the run of failures; and a trace whose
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
    // The model call and the failed tool call end first; their agent span, the trace's root and the only span to name the
    // conversation (as opentelemetry-util-genai sets it), comes in a later export.
    const calls = exportOf(
      span('00f067aa0ba902b7', 'b7ad6b7169203331', [['gen_ai.operation.name', 'chat'], ['gen_ai.response.model', 'model-x'], ['gen_ai.usage.input_tokens', 1200], ['gen_ai.usage.cache_read.input_tokens', 1000], ['gen_ai.usage.output_tokens', 40]]),
      span('00f067aa0ba902b8', 'b7ad6b7169203331', [['gen_ai.operation.name', 'execute_tool'], ['gen_ai.tool.name', 'lookup_order'], ['error.type', 'HTTPError']], true),
    );
    expect((await post(calls)).body).toEqual({});
    await post(calls); // The exporter resends it.
    expect(fleet.liveViews()).toEqual([expect.objectContaining({ nativeId: TRACE, status: 'running', toolFailures: 1 })]);
    await post(exportOf(span('b7ad6b7169203331', null, [['gen_ai.operation.name', 'invoke_agent'], ['gen_ai.agent.name', 'Support Agent'], ['gen_ai.conversation.id', 'conv-1']])));
    // 200 uncached × $2 + 1,000 cache reads × $0.50 + 40 × $10, per million: $0.0013, in the conversation alone.
    const views = fleet.liveViews();
    expect(views).toHaveLength(1);
    const [view] = views;
    expect(view).toMatchObject({ nativeId: 'conv-1', name: 'Support Agent', provider: 'support-bot', status: 'waiting', waitReason: 'idle', toolFailures: 0, costUsd: expect.closeTo(0.0013, 9) });
    expect(view?.record).toMatchObject({ turns: 1, requests: 1, toolCalls: 1, knownCalls: 1, failedCalls: 1 });
    expect(fleet.kpis().costToday).toBeCloseTo(0.0013, 9);
    expect(fleet.rows(view!.id, {}).rows.find((r) => r.kind === 'turn')).toMatchObject({ t1: T0 + 1000, end: 'answer' });
    expect(fleet.issues('all', false, true).issues).toEqual([expect.objectContaining({ tool: 'lookup_order', calls: 1 })]);
    fleet.close();
  });
});
