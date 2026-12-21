// Express app assembly: security headers, Host check, API/MCP/SSE routes, built UI entries with
// `<meta name="sitrep-base">` injected, generated PWA manifest, and strict mounting under `basePath`.
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import type { Fleet } from './fleet/fleet.js';
import { createFleetRouter, type ServerFacts } from './fleet/routes.js';
import { createRouter } from './routes.js';
import { inlineScriptHashes, securityHeaders } from './securityHeaders.js';
import { hostCheck } from './hostCheck.js';
import { buildManifest, parseBasePath, prepareHtml } from './basePath.js';
import { silentLogger, type Logger } from './logger.js';

export interface CreateAppOptions {
  fleet: Fleet;
  token: string | null;
  logger?: Logger;
  onSignIn?: RequestHandler;
  server: ServerFacts;
  basePath?: string;
  frontendDist: string;
  getShPath: string;
}

/** Reads a built HTML page; returns null when there is no built UI or when the file cannot be read (logged). */
function readBuiltPage(file: string, logger: Logger): string | null {
  if (!fs.existsSync(file)) return null;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    logger.warn(`sitrep: could not read ${file}: ${(err as Error).message}`);
    return null;
  }
}

/** Extracts the `?query` suffix from `req.originalUrl` so 301 directory redirects preserve query parameters. */
function searchOf(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? '' : url.slice(q);
}

export function createApp(options: CreateAppOptions): Express {
  const { fleet, token, logger = silentLogger, onSignIn, server, frontendDist, getShPath } = options;
  const basePath = parseBasePath(options.basePath);

  const app = express();
  app.disable('x-powered-by');
  // A TLS proxy on this machine (Tailscale Serve) names the client's address and protocol in X-Forwarded-For and
  // X-Forwarded-Proto, which only a loopback peer is trusted to set (Express's 'loopback' preset: 127.0.0.0/8 and ::1). The sign-in
  // cookie's Secure, the plain-HTTP note, the lockout and the limiters then follow the client; any other peer is the client.
  app.set('trust proxy', 'loopback');

  const rawDashboard = readBuiltPage(path.join(frontendDist, 'index.html'), logger);
  const rawPhone = readBuiltPage(path.join(frontendDist, 'phone', 'index.html'), logger);
  // The inline scripts of both built pages, the dashboard and the phone page, each allowed whatever it holds.
  // Computed from the raw built HTML; injecting `<meta name="sitrep-base">` never alters script hashes.
  const pageScripts = [...new Set([rawDashboard, rawPhone].flatMap((html) => (html ? inlineScriptHashes(html) : [])))];
  const dashboardHtml = rawDashboard === null ? null : prepareHtml(rawDashboard, basePath, 'dashboard');
  const phoneHtml = rawPhone === null ? null : prepareHtml(rawPhone, basePath, 'phone');
  const manifestJson = buildManifest(basePath);

  // First, ahead of every route: a name that is not ours is a page on another site rebound to this address.
  app.use(hostCheck({ bind: server.host, allowed: server.allowedHosts, logger }));
  app.use(securityHeaders(pageScripts));

  const sendDashboard: RequestHandler = (_req, res) => {
    if (dashboardHtml === null) return void res.status(404).type('text/plain').send('Dashboard UI is not built; run npm run build.');
    res.type('text/html; charset=utf-8').send(dashboardHtml);
  };
  const sendPhone: RequestHandler = (_req, res) => {
    if (phoneHtml === null) return void res.status(404).type('text/plain').send('Phone UI is not built; run npm run build.');
    res.type('text/html; charset=utf-8').send(phoneHtml);
  };

  // A cap on page fetches from one address for the routes that serve HTML; no API call counts.
  const pageLimiter = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false, message: 'too many requests' });

  const mount = express.Router();
  mount.use('/api/fleet', createFleetRouter(fleet, { token, logger, onSignIn, server, basePath }));
  mount.use(createRouter());

  // The install script a new machine pipes to sh: this clone's own copy, so Add a machine's line works the day the
  // server is deployed, as Rancher and Teleport give their agents' installs from the server they join. Open, as the public file is.
  mount.get('/get.sh', (_req, res) => res.type('text/plain').sendFile(getShPath));
  mount.get('/manifest.webmanifest', (_req, res) => res.type('application/manifest+json').send(manifestJson));
  // Express's default non-strict, case-insensitive router matches `/phone`, `/PHONE`, and `/phone/`;
  // redirect whenever the trailing slash is missing and preserve any query string.
  mount.get('/phone', (req, res, next) => {
    if (!req.path.endsWith('/')) return void res.redirect(301, `${basePath}/phone/${searchOf(req.originalUrl)}`);
    next();
  });
  mount.get(['/', '/index.html'], pageLimiter, sendDashboard);
  mount.get(['/phone/', '/phone/index.html'], pageLimiter, sendPhone);
  // Serve built static assets without serving un-injected index.html or issuing root-relative directory redirects.
  mount.use(express.static(frontendDist, { index: false, redirect: false }));
  mount.get('*', pageLimiter, sendDashboard);

  if (basePath === '') {
    app.use(mount);
  } else {
    // Redirect bare prefix (any case) without trailing slash to `${basePath}/`, preserving query strings;
    // `/sitrep-other` does not match either route.
    app.get(basePath, (req, res, next) => {
      if (!req.path.endsWith('/')) return void res.redirect(301, `${basePath}/${searchOf(req.originalUrl)}`);
      next();
    });
    app.use(basePath, mount);
  }

  return app;
}
