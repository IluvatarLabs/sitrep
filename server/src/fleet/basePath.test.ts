// Sub-path reverse proxy support (`SITREP_BASE_PATH`): validation, URL parsing, mounted Express
// app redirects/HTML/CSP/manifest/cookies/MCP, and Web Push notification URLs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { buildManifest, injectBaseMeta, parseBasePath, parseServerUrl, prepareHtml } from '../basePath.js';
import { createApp } from '../app.js';
import { inlineScriptHashes } from '../securityHeaders.js';
import { silentLogger } from '../logger.js';
import { TOKEN_HEADER } from './protocol.js';
import { sessionKey } from './db.js';
import { fixture, testFleet } from './testing.js';

const sendNotificationMock = vi.fn().mockResolvedValue({});

vi.mock('web-push', () => ({
  generateVAPIDKeys: () => ({ publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', privateKey: 'test-private-key' }),
  sendNotification: (...args: unknown[]) => sendNotificationMock(...args),
  WebPushError: class WebPushError extends Error {
    constructor(
      message: string,
      readonly statusCode: number,
    ) {
      super(message);
    }
  },
}));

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
    `<!doctype html><html><head><title>SITREP</title><link rel="icon" href="./favicon.svg" /><script>${DASHBOARD_SCRIPT}</script><script type="module" src="./assets/app.js"></script><link rel="stylesheet" href="./assets/main.css" /></head><body><div id="root"></div></body></html>`,
  );
  fs.writeFileSync(
    path.join(frontendDist, 'phone', 'index.html'),
    `<!doctype html><html><head><title>SITREP Phone</title><link rel="icon" href="../favicon.svg" /><link rel="manifest" href="../manifest.webmanifest" /><link rel="apple-touch-icon" href="../icon-192.png" /><script>${PHONE_SCRIPT}</script><script type="module" src="../assets/phone.js"></script></head><body><div id="root"></div></body></html>`,
  );
  fs.writeFileSync(path.join(frontendDist, 'sw.js'), 'self.addEventListener("install", () => {});');
  fs.writeFileSync(path.join(frontendDist, 'assets', 'app.js'), 'console.log("ok");');
  const getShPath = path.join(dir, 'get.sh');
  fs.writeFileSync(getShPath, '#!/bin/sh\necho sitrep\n');
  return { frontendDist, getShPath };
}

afterEach(() => {
  sendNotificationMock.mockClear();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('parseBasePath', () => {
  it('accepts empty, root, and clean sub-paths while normalizing trailing slashes', () => {
    expect(parseBasePath(undefined)).toBe('');
    expect(parseBasePath('')).toBe('');
    expect(parseBasePath('   ')).toBe('');
    expect(parseBasePath('/')).toBe('');
    expect(parseBasePath('///')).toBe('');
    expect(parseBasePath('/sitrep')).toBe('/sitrep');
    expect(parseBasePath('/sitrep/')).toBe('/sitrep');
    expect(parseBasePath('/tools/sitrep/')).toBe('/tools/sitrep');
    expect(parseBasePath('  /tools/sitrep/  ')).toBe('/tools/sitrep');
    expect(parseBasePath('/v1.2_foo~bar-baz')).toBe('/v1.2_foo~bar-baz');
    expect(parseBasePath(`/${'a'.repeat(127)}`)).toBe(`/${'a'.repeat(127)}`);
  });

  it('rejects missing leading slash, empty segments, dot segments, special chars, and >128 chars', () => {
    const bad = [
      'sitrep',
      'sitrep/',
      '//a',
      '/a//b',
      '/a/..',
      '/a/.',
      '/..',
      '/.',
      '/a?b',
      '/a#b',
      '/a b',
      '/a\nb',
      '/a"b',
      '/a$b',
      '/a%2e%2e',
      `/${'a'.repeat(128)}`,
    ];
    for (const value of bad) {
      expect(() => parseBasePath(value), `expected ${JSON.stringify(value)} to throw`).toThrow();
    }
  });
});

describe('parseServerUrl', () => {
  it('accepts clean http/https origins and sub-paths and strips trailing slashes', () => {
    expect(parseServerUrl('http://192.0.2.10:7487')).toBe('http://192.0.2.10:7487');
    expect(parseServerUrl('http://192.0.2.10:7487/')).toBe('http://192.0.2.10:7487');
    expect(parseServerUrl('https://host.example/sitrep')).toBe('https://host.example/sitrep');
    expect(parseServerUrl('https://host.example/sitrep/')).toBe('https://host.example/sitrep');
    expect(parseServerUrl('https://host.example/tools/sitrep/')).toBe('https://host.example/tools/sitrep');
    expect(parseServerUrl('http://[::1]:7487/sitrep/')).toBe('http://[::1]:7487/sitrep');
  });

  it('rejects credentials, queries, fragments, dot-segments, double slashes, control chars, quotes, and >128-char paths', () => {
    const bad = [
      '',
      'ftp://host.example/sitrep',
      'http://',
      'https://user:pass@host.example/sitrep',
      'https://user@host.example/sitrep',
      'https://@host.example/sitrep',
      'https://host.example/a/../b',
      'https://host.example/a/./b',
      'https://host.example//sitrep',
      'https://host.example/sitrep?a=1',
      'https://host.example/sitrep?',
      'https://host.example/sitrep#x',
      'https://host.example/sitrep#',
      'https://host.example/sit rep',
      'https://host.example/sit\nrep',
      'https://host.example/sit"rep',
      "https://host.example/sit'rep",
      'https://host.example/sit$rep',
      'https://host.example/a\\b',
      `https://host.example/${'a'.repeat(128)}`,
    ];
    for (const value of bad) {
      expect(() => parseServerUrl(value), `expected ${JSON.stringify(value)} to throw`).toThrow();
    }
  });
});

describe('injectBaseMeta, prepareHtml, and buildManifest', () => {
  it('injects sitrep-base meta and rewrites relative assets without altering inline script hashes', () => {
    const rawDash = `<!doctype html><html><head><title>T</title><link rel="icon" href="./favicon.svg" /><script>${DASHBOARD_SCRIPT}</script><script type="module" src="./assets/main.js"></script></head><body></body></html>`;
    const injected = injectBaseMeta(rawDash, '/sitrep');
    expect(injected).toContain('<meta name="sitrep-base" content="/sitrep" />');
    expect(inlineScriptHashes(injected)).toEqual(inlineScriptHashes(rawDash));

    const prepDash = prepareHtml(rawDash, '/sitrep', 'dashboard');
    expect(prepDash).toContain('<meta name="sitrep-base" content="/sitrep" />');
    expect(prepDash).toContain('href="/sitrep/favicon.svg"');
    expect(prepDash).toContain('src="/sitrep/assets/main.js"');
    expect(inlineScriptHashes(prepDash)).toEqual(inlineScriptHashes(rawDash));

    const prepDashRoot = prepareHtml(rawDash, '', 'dashboard');
    expect(prepDashRoot).toContain('href="/favicon.svg"');
    expect(prepDashRoot).toContain('src="/assets/main.js"');
    expect(inlineScriptHashes(prepDashRoot)).toEqual(inlineScriptHashes(rawDash));

    const rawPhone = `<!doctype html><html><head><link rel="icon" href="../favicon.svg" /><link rel="manifest" href="../manifest.webmanifest" /><script>${PHONE_SCRIPT}</script><script type="module" src="../assets/phone.js"></script></head><body></body></html>`;
    const prepPhone = prepareHtml(rawPhone, '/sitrep', 'phone');
    expect(prepPhone).toContain('href="/sitrep/favicon.svg"');
    expect(prepPhone).toContain('href="/sitrep/manifest.webmanifest"');
    expect(prepPhone).toContain('src="/sitrep/assets/phone.js"');
    expect(inlineScriptHashes(prepPhone)).toEqual(inlineScriptHashes(rawPhone));
  });

  it('generates explicit manifest paths for sub-path and root', () => {
    expect(JSON.parse(buildManifest('/sitrep'))).toMatchObject({
      id: '/sitrep/phone/',
      start_url: '/sitrep/phone/',
      scope: '/sitrep/phone/',
      icons: [
        { src: '/sitrep/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/sitrep/icon-512.png', sizes: '512x512', type: 'image/png' },
      ],
    });
    expect(JSON.parse(buildManifest(''))).toMatchObject({
      id: '/phone/',
      start_url: '/phone/',
      scope: '/phone/',
    });
  });
});

describe('mounted app under SITREP_BASE_PATH=/sitrep', () => {
  const buildMountedApp = (basePath = '/sitrep', allowedHosts: string[] = ['sitrep.example']) => {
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
  };

  it('redirects bare prefix, serves prefixed HTML with CSP hashes, manifest, static assets, and 404s outside prefix', async () => {
    const { app, fleet } = buildMountedApp('/sitrep');
    try {
      // Bare prefix (any case) -> 301 to /sitrep/, preserving query strings
      const bare = await request(app).get('/sitrep');
      expect(bare.status).toBe(301);
      expect(bare.headers.location).toBe('/sitrep/');

      const bareUpper = await request(app).get('/SITREP');
      expect(bareUpper.status).toBe(301);
      expect(bareUpper.headers.location).toBe('/sitrep/');

      const bareQuery = await request(app).get('/sitrep?foo=1');
      expect(bareQuery.status).toBe(301);
      expect(bareQuery.headers.location).toBe('/sitrep/?foo=1');

      // Sibling path and root -> 404 (strict mount, no prefix-collision or dual-mount)
      expect((await request(app).get('/sitrep-other')).status).toBe(404);
      expect((await request(app).get('/')).status).toBe(404);
      expect((await request(app).get('/phone')).status).toBe(404);
      expect((await request(app).get('/api/fleet/state')).status).toBe(404);

      // Dashboard HTML carries sitrep-base meta, absolute prefixed asset paths, and preserves CSP base-uri 'none' + inline script hash
      const dash = await request(app).get('/sitrep/');
      expect(dash.status).toBe(200);
      expect(dash.headers['content-type']).toMatch(/text\/html/);
      expect(dash.text).toContain('<meta name="sitrep-base" content="/sitrep" />');
      expect(dash.text).toContain('href="/sitrep/favicon.svg"');
      expect(dash.text).toContain('src="/sitrep/assets/app.js"');
      const expectedHashes = inlineScriptHashes(`<script>${DASHBOARD_SCRIPT}</script>`);
      expect(dash.headers['content-security-policy']).toContain("base-uri 'none'");
      expect(dash.headers['content-security-policy']).toContain(`'${expectedHashes[0]}'`);

      // Nested SPA fallback keeps absolute prefixed asset URLs
      const deep = await request(app).get('/sitrep/some/deep/path');
      expect(deep.status).toBe(200);
      expect(deep.text).toContain('href="/sitrep/favicon.svg"');
      expect(deep.text).toContain('src="/sitrep/assets/app.js"');

      // Phone directory redirect (any case, query preserved) and HTML (no redirect loop!)
      const phoneBare = await request(app).get('/sitrep/phone');
      expect(phoneBare.status).toBe(301);
      expect(phoneBare.headers.location).toBe('/sitrep/phone/');

      const phoneUpper = await request(app).get('/sitrep/PHONE');
      expect(phoneUpper.status).toBe(301);
      expect(phoneUpper.headers.location).toBe('/sitrep/phone/');

      const phoneQuery = await request(app).get('/sitrep/phone?a=1');
      expect(phoneQuery.status).toBe(301);
      expect(phoneQuery.headers.location).toBe('/sitrep/phone/?a=1');

      const phonePage = await request(app).get('/sitrep/phone/');
      expect(phonePage.status).toBe(200);
      expect(phonePage.text).toContain('<meta name="sitrep-base" content="/sitrep" />');
      expect(phonePage.text).toContain('SITREP Phone');
      expect(phonePage.text).toContain('href="/sitrep/favicon.svg"');
      expect(phonePage.text).toContain('href="/sitrep/manifest.webmanifest"');
      expect(phonePage.text).toContain('src="/sitrep/assets/phone.js"');

      // Generated manifest
      const manifest = await request(app).get('/sitrep/manifest.webmanifest');
      expect(manifest.status).toBe(200);
      expect(manifest.headers['content-type']).toMatch(/application\/manifest\+json/);
      expect(JSON.parse(manifest.text)).toMatchObject({
        id: '/sitrep/phone/',
        start_url: '/sitrep/phone/',
        scope: '/sitrep/phone/',
      });

      // Static assets, get.sh, and health/404 API routes (JSON 404, never SPA HTML)
      expect((await request(app).get('/sitrep/sw.js')).status).toBe(200);
      expect((await request(app).get('/sitrep/assets/app.js')).status).toBe(200);
      expect((await request(app).get('/sitrep/get.sh')).status).toBe(200);
      expect((await request(app).get('/sitrep/api/health')).body).toEqual({ status: 'ok' });
      await request(app).get('/sitrep/api/nope').expect(404).expect('content-type', /json/);
      await request(app).get('/sitrep/.well-known/oauth-authorization-server').expect(404).expect('content-type', /json/);
    } finally {
      fleet.close();
    }
  });

  it('scopes sign-in, sign-out, and sign-out-everywhere cookies to Path=/sitrep/api', async () => {
    const { app, fleet } = buildMountedApp('/sitrep');
    try {
      const browser = request.agent(app);

      const signInRes = await browser.post('/sitrep/api/fleet/respond/sign-in').set(RESPOND_H).send({ name: 'Admin', token: SECRET });
      expect(signInRes.status).toBe(200);
      const setCookies = signInRes.headers['set-cookie'] as unknown as string[];
      expect(setCookies.some((c) => c.includes('sitrep_respond=') && c.includes('Path=/sitrep/api') && c.includes('HttpOnly') && c.includes('SameSite=Strict'))).toBe(true);

      const me = await browser.get('/sitrep/api/fleet/respond/me');
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ signedIn: true, name: 'Admin' });

      const signOutRes = await browser.post('/sitrep/api/fleet/respond/sign-out').set(RESPOND_H);
      expect(signOutRes.status).toBe(200);
      const clearCookies = signOutRes.headers['set-cookie'] as unknown as string[];
      expect(clearCookies.some((c) => c.includes('sitrep_respond=;') && c.includes('Path=/sitrep/api'))).toBe(true);

      // Sign in again and test sign-out-everywhere cookie path too
      await browser.post('/sitrep/api/fleet/respond/sign-in').set(RESPOND_H).send({ name: 'Admin', token: SECRET });
      const signOutAll = await browser.post('/sitrep/api/fleet/respond/sign-out-everywhere').set(RESPOND_H);
      expect(signOutAll.status).toBe(200);
      const clearAllCookies = signOutAll.headers['set-cookie'] as unknown as string[];
      expect(clearAllCookies.some((c) => c.includes('sitrep_respond=;') && c.includes('Path=/sitrep/api'))).toBe(true);
    } finally {
      fleet.close();
    }
  });

  it('returns prefixed session URLs from MCP and ignores spoofed X-Forwarded-Prefix', async () => {
    const { app, fleet } = buildMountedApp('/sitrep', ['sitrep.example']);
    try {
      const r = fixture('claude');
      const rep = await request(app).post('/sitrep/api/fleet/report').set(TOKEN_HEADER, SECRET).send(r);
      expect(rep.status).toBe(200);
      const expectedKey = sessionKey(r.session.id, r.machine.id);

      const mcpRes = await request(app)
        .post('/sitrep/api/fleet/mcp')
        .set('Host', 'sitrep.example')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-Prefix', '/evil')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'fleet_status', arguments: {} },
        });
      expect(mcpRes.status).toBe(200);
      const raw = mcpRes.text;
      // Streamable HTTP may return JSON directly or SSE `data: {...}`
      const jsonLine = raw.startsWith('{') ? raw : raw.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? '';
      const rpc = JSON.parse(jsonLine) as { result?: { content?: { text?: string }[] } };
      const statusPayload = JSON.parse(rpc.result?.content?.[0]?.text ?? '{}') as { sessions?: { id: string; url: string }[] };
      const row = statusPayload.sessions?.find((s) => s.id === expectedKey);
      expect(row?.url).toBe(`https://sitrep.example/sitrep/#/s/${encodeURIComponent(expectedKey)}`);
      expect(row?.url).not.toContain('/evil');
    } finally {
      fleet.close();
    }
  });

  it('emits prefixed phone URLs in Web Push notifications', async () => {
    const { app, fleet } = buildMountedApp('/sitrep');
    try {
      const browser = request.agent(app);
      expect((await browser.post('/sitrep/api/fleet/respond/sign-in').set(RESPOND_H).send({ name: 'Admin', token: SECRET })).status).toBe(200);
      const subRes = await browser.post('/sitrep/api/fleet/respond/push').set(RESPOND_H).send({
        endpoint: 'https://push.example/sub/1',
        keys: { p256dh: Buffer.alloc(65, 1).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') },
      });
      expect(subRes.status).toBe(200);

      // Report a session that needs the owner (waiting for permission / ask)
      const r = fixture('codex');
      const expectedKey = sessionKey(r.session.id, r.machine.id);
      const rep = await request(app).post('/sitrep/api/fleet/report').set(TOKEN_HEADER, SECRET).send(r);
      expect(rep.status).toBe(200);

      // Wait briefly for the fire-and-forget async send() to invoke web-push
      await vi.waitFor(() => {
        expect(sendNotificationMock).toHaveBeenCalledTimes(1);
      });
      const payload = JSON.parse(String(sendNotificationMock.mock.calls[0]![1])) as { url: string };
      expect(payload.url).toBe(`/sitrep/phone/#/s/${encodeURIComponent(expectedKey)}`);
    } finally {
      fleet.close();
    }
  });

  it('works identically in root mode (basePath empty) and survives missing frontend/dist', async () => {
    const { app, fleet } = buildMountedApp('');
    try {
      const dash = await request(app).get('/');
      expect(dash.status).toBe(200);
      expect(dash.text).toContain('<meta name="sitrep-base" content="" />');
      expect(dash.text).toContain('href="/favicon.svg"');
      expect(dash.text).toContain('src="/assets/app.js"');

      // Root nested SPA fallback resolves assets from root, not relative to /foo/
      const deepRoot = await request(app).get('/foo/bar');
      expect(deepRoot.status).toBe(200);
      expect(deepRoot.text).toContain('href="/favicon.svg"');
      expect(deepRoot.text).toContain('src="/assets/app.js"');

      const phoneBare = await request(app).get('/phone');
      expect(phoneBare.status).toBe(301);
      expect(phoneBare.headers.location).toBe('/phone/');

      const phoneUpper = await request(app).get('/Phone');
      expect(phoneUpper.status).toBe(301);
      expect(phoneUpper.headers.location).toBe('/phone/');

      const phoneQuery = await request(app).get('/phone?a=1');
      expect(phoneQuery.status).toBe(301);
      expect(phoneQuery.headers.location).toBe('/phone/?a=1');

      const phonePage = await request(app).get('/phone/');
      expect(phonePage.status).toBe(200);
      expect(phonePage.text).toContain('<meta name="sitrep-base" content="" />');
      expect(phonePage.text).toContain('href="/manifest.webmanifest"');
      expect(phonePage.text).toContain('src="/assets/phone.js"');

      const signIn = await request(app).post('/api/fleet/respond/sign-in').set(RESPOND_H).send({ name: 'Admin', token: SECRET });
      expect(signIn.status).toBe(200);
      const setCookies = signIn.headers['set-cookie'] as unknown as string[];
      expect(setCookies.some((c) => c.includes('Path=/api') && !c.includes('Path=/sitrep/api'))).toBe(true);
    } finally {
      fleet.close();
    }

    // Missing frontendDist should not crash startup
    const fleet2 = testFleet(Date.now);
    try {
      const noDistApp = createApp({
        fleet: fleet2,
        token: SECRET,
        logger: silentLogger,
        server: { host: '127.0.0.1', port: 7487, allowedHosts: [], logLevel: 'error' },
        basePath: '/sitrep',
        frontendDist: path.join(os.tmpdir(), 'sitrep-does-not-exist-99999'),
        getShPath: path.join(os.tmpdir(), 'get.sh'),
      });
      expect((await request(noDistApp).get('/sitrep/api/health')).status).toBe(200);
      expect((await request(noDistApp).get('/sitrep/')).status).toBe(404);
      expect((await request(noDistApp).get('/sitrep/phone/')).status).toBe(404);
    } finally {
      fleet2.close();
    }
  });
});
