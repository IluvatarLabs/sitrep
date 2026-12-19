// The MCP links keep a trusted proxy's X-Forwarded-Prefix (SITREP served under a sub path), and ignore it from anyone else.
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { forwardedPrefix } from './mcp.js';

/** An app that answers with the prefix it reads, trusting the loopback proxy as index.ts does, or nothing. */
function app(trust: string | false) {
  const a = express();
  a.set('trust proxy', trust);
  a.get('/', (req, res) => res.send(forwardedPrefix(req)));
  return a;
}

describe('forwardedPrefix', () => {
  it('is empty without the header', async () => {
    expect((await request(app('loopback')).get('/')).text).toBe('');
  });

  it("keeps a trusted proxy's prefix, without its trailing slash", async () => {
    expect((await request(app('loopback')).get('/').set('X-Forwarded-Prefix', '/sitrep')).text).toBe('/sitrep');
    expect((await request(app('loopback')).get('/').set('X-Forwarded-Prefix', '/tools/sitrep/')).text).toBe('/tools/sitrep');
  });

  it('ignores the header from a peer that is not a trusted proxy', async () => {
    expect((await request(app(false)).get('/').set('X-Forwarded-Prefix', '/sitrep')).text).toBe('');
  });

  it('ignores a value that is not a plain path', async () => {
    for (const bad of ['sitrep', '//evil.example', '/a?b', '/a b', 'https://evil.example', '/', '/a/../b#x'])
      expect((await request(app('loopback')).get('/').set('X-Forwarded-Prefix', bad)).text, bad).toBe('');
  });
});

describe('MCP session links behind a sub-path proxy', () => {
  const SECRET = 'a-long-test-secret-for-the-reports-00000';

  /** The URLs in fleet_status's answer for one stored session, called with `headers`. */
  async function links(headers: Record<string, string>): Promise<string[]> {
    const { createFleetRouter } = await import('./routes.js');
    const { testFleet, fixture } = await import('./testing.js');
    const { TOKEN_HEADER } = await import('./protocol.js');
    const fleet = testFleet(Date.now);
    const a = express();
    a.set('trust proxy', 'loopback');
    a.use('/api/fleet', createFleetRouter(fleet, { token: SECRET }));
    await request(a).post('/api/fleet/report').set(TOKEN_HEADER, SECRET).send(fixture('claude')).expect(200);
    const res = await request(a)
      .post('/api/fleet/mcp')
      .set({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers })
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_status', arguments: {} } });
    return [...new Set(res.text.match(/https?:\/\/[^"\\]+/g) ?? [])];
  }

  it('puts the prefix between the host and the page', async () => {
    const got = await links({ host: 'sitrep.example', 'x-forwarded-proto': 'https', 'x-forwarded-prefix': '/sitrep' });
    expect(got.length).toBeGreaterThan(0);
    for (const url of got) expect(url).toMatch(/^https:\/\/sitrep\.example\/sitrep\/#\/s\//);
  });

  it('links at the root without the header', async () => {
    const got = await links({ host: 'sitrep.example' });
    expect(got.length).toBeGreaterThan(0);
    for (const url of got) expect(url).toMatch(/^http:\/\/sitrep\.example\/#\/s\//);
  });
});
