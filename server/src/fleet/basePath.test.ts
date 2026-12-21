// Sub-path reverse proxy invariants (`SITREP_BASE_PATH`): strict prefix isolation, CSP hash preservation,
// cookie Path scoping, MCP spoofed-header immunity, and root-mode parity.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { inlineScriptHashes } from '../securityHeaders.js';
import { silentLogger } from '../logger.js';
import { TOKEN_HEADER } from './protocol.js';
import { sessionKey } from './db.js';
import { fixture, testFleet } from './testing.js';

const SECRET = 'a-long-test-secret-for-subpath-tests-000';
const RESPOND_H = { 'X-Sitrep-Respond': '1' };
const DASHBOARD_SCRIPT = 'document.documentElement.setAttribute("data-theme","light");';
const PHONE_SCRIPT = 'document.documentElement.setAttribute("data-theme","dark");';
const tempDirs: string[] = [];

function makeDistFixture(): { frontendDist: string; getShPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitrep-subpath-test-'));
  tempDirs.push(dir);
  const frontendDist = path.join(dir, 'dist');
  fs.mkdirSync(path.join(frontendDist, 'phone'), { recursive: true });
  fs.mkdirSync(path.join(frontendDist, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(frontendDist, 'index.html'),
    `<!doctype html><html><head><title>SITREP</title><link rel="icon" href="./favicon.svg" /><script>${DASHBOARD_SCRIPT}</script><script type="module" src="./assets/app.js"></script></head><body><div id="root"></div></body></html>`,
  );
  fs.writeFileSync(
    path.join(frontendDist, 'phone', 'index.html'),
    `<!doctype html><html><head><title>SITREP Phone</title><link rel="icon" href="../favicon.svg" /><link rel="manifest" href="../manifest.webmanifest" /><script>${PHONE_SCRIPT}</script><script type="module" src="../assets/phone.js"></script></head><body><div id="root"></div></body></html>`,
  );
  fs.writeFileSync(path.join(frontendDist, 'assets', 'app.js'), 'console.log("ok");');
  const getShPath = path.join(dir, 'get.sh');
  fs.writeFileSync(getShPath, '#!/bin/sh\necho sitrep\n');
  return { frontendDist, getShPath };
}

function buildMountedApp(basePath = '/sitrep', allowedHosts: string[] = ['sitrep.example']) {
  const fleet = testFleet(Date.now);
  const { frontendDist, getShPath } = makeDistFixture();
  const app = createApp({
    fleet,
    token: SECRET,
    logger: silentLogger,
    server: { host: '127.0.0.1', port: 7487, allowedHosts, logLevel: 'error' },
    basePath,
    frontendDist,
    getShPath,
  });
  return { app, fleet };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('SITREP_BASE_PATH security and routing invariants', () => {
  it('enforces strict prefix mount, trailing-slash 301s with query preservation, prefixed assets, CSP hashes, and manifest', async () => {
    const { app, fleet } = buildMountedApp('/sitrep');
    try {
      // Bare prefix (case-insensitive) and /phone -> 301 preserving query string.
      const bare = await request(app).get('/SITREP?foo=1');
      expect(bare.status).toBe(301);
      expect(bare.headers.location).toBe('/sitrep/?foo=1');

      const phoneBare = await request(app).get('/sitrep/PHONE?a=1');
      expect(phoneBare.status).toBe(301);
      expect(phoneBare.headers.location).toBe('/sitrep/phone/?a=1');

      // Nothing leaks outside the prefix (no root dual-mount or sibling prefix match).
      for (const outside of ['/', '/phone', '/sitrep-other', '/api/fleet/state']) {
        expect((await request(app).get(outside)).status).toBe(404);
      }

      // Dashboard HTML (and nested SPA fallback) rewrites assets under /sitrep while keeping CSP base-uri 'none' + inline script hash intact.
      const dash = await request(app).get('/sitrep/');
      expect(dash.status).toBe(200);
      expect(dash.text).toContain('<meta name="sitrep-base" content="/sitrep" />');
      expect(dash.text).toContain('src="/sitrep/assets/app.js"');
      const [expectedHash] = inlineScriptHashes(`<script>${DASHBOARD_SCRIPT}</script>`);
      expect(dash.headers['content-security-policy']).toContain("base-uri 'none'");
      expect(dash.headers['content-security-policy']).toContain(`'${expectedHash}'`);

      const deep = await request(app).get('/sitrep/some/deep/path');
      expect(deep.status).toBe(200);
      expect(deep.text).toContain('src="/sitrep/assets/app.js"');

      // Phone HTML, generated manifest, and API JSON 404.
      const phone = await request(app).get('/sitrep/phone/');
      expect(phone.status).toBe(200);
      expect(phone.text).toContain('href="/sitrep/manifest.webmanifest"');
      expect(phone.text).toContain('src="/sitrep/assets/phone.js"');

      const manifest = await request(app).get('/sitrep/manifest.webmanifest');
      expect(manifest.status).toBe(200);
      expect(JSON.parse(manifest.text)).toMatchObject({ id: '/sitrep/phone/', start_url: '/sitrep/phone/', scope: '/sitrep/phone/' });
      await request(app).get('/sitrep/api/nope').expect(404).expect('content-type', /json/);
    } finally {
      fleet.close();
    }
  });

  it('scopes sign-in, sign-out, and sign-out-everywhere cookies to Path=/sitrep/api', async () => {
    const { app, fleet } = buildMountedApp('/sitrep');
    try {
      const browser = request.agent(app);
      const signIn = await browser.post('/sitrep/api/fleet/respond/sign-in').set(RESPOND_H).send({ name: 'Admin', token: SECRET });
      expect(signIn.status).toBe(200);
      const setCookies = signIn.headers['set-cookie'] as unknown as string[];
      expect(setCookies.some((c) => c.includes('sitrep_respond=') && c.includes('Path=/sitrep/api') && c.includes('HttpOnly') && c.includes('SameSite=Strict'))).toBe(true);
      expect((await browser.get('/sitrep/api/fleet/respond/me')).body).toMatchObject({ signedIn: true, name: 'Admin' });

      const signOut = await browser.post('/sitrep/api/fleet/respond/sign-out').set(RESPOND_H);
      expect((signOut.headers['set-cookie'] as unknown as string[]).some((c) => c.includes('sitrep_respond=;') && c.includes('Path=/sitrep/api'))).toBe(true);

      await browser.post('/sitrep/api/fleet/respond/sign-in').set(RESPOND_H).send({ name: 'Admin', token: SECRET });
      const signOutAll = await browser.post('/sitrep/api/fleet/respond/sign-out-everywhere').set(RESPOND_H);
      expect((signOutAll.headers['set-cookie'] as unknown as string[]).some((c) => c.includes('sitrep_respond=;') && c.includes('Path=/sitrep/api'))).toBe(true);
    } finally {
      fleet.close();
    }
  });

  it('returns prefixed session URLs from MCP and ignores spoofed X-Forwarded-Prefix', async () => {
    const { app, fleet } = buildMountedApp('/sitrep', ['sitrep.example']);
    try {
      const r = fixture('claude');
      expect((await request(app).post('/sitrep/api/fleet/report').set(TOKEN_HEADER, SECRET).send(r)).status).toBe(200);
      const expectedKey = sessionKey(r.session.id, r.machine.id);

      const mcpRes = await request(app)
        .post('/sitrep/api/fleet/mcp')
        .set('Host', 'sitrep.example')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-Prefix', '/evil')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_status', arguments: {} } });
      expect(mcpRes.status).toBe(200);
      const jsonLine = mcpRes.text.startsWith('{') ? mcpRes.text : mcpRes.text.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? '';
      const rpc = JSON.parse(jsonLine) as { result?: { content?: { text?: string }[] } };
      const status = JSON.parse(rpc.result?.content?.[0]?.text ?? '{}') as { sessions?: { id: string; url: string }[] };
      const row = status.sessions?.find((s) => s.id === expectedKey);
      expect(row?.url).toBe(`https://sitrep.example/sitrep/#/s/${encodeURIComponent(expectedKey)}`);
      expect(row?.url).not.toContain('/evil');
    } finally {
      fleet.close();
    }
  });

  it('preserves root-mode (basePath empty) asset rewriting and Path=/api cookie scoping', async () => {
    const { app, fleet } = buildMountedApp('');
    try {
      const deep = await request(app).get('/foo/bar');
      expect(deep.status).toBe(200);
      expect(deep.text).toContain('<meta name="sitrep-base" content="" />');
      expect(deep.text).toContain('src="/assets/app.js"');

      const signIn = await request(app).post('/api/fleet/respond/sign-in').set(RESPOND_H).send({ name: 'Admin', token: SECRET });
      expect(signIn.status).toBe(200);
      const setCookies = signIn.headers['set-cookie'] as unknown as string[];
      expect(setCookies.some((c) => c.includes('Path=/api') && !c.includes('Path=/sitrep/api'))).toBe(true);
    } finally {
      fleet.close();
    }
  });
});
