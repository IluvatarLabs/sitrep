// Sub-path reverse proxy support (`SITREP_BASE_PATH`): strict validation, `<meta name="sitrep-base">`
// injection for the built HTML entries, and startup PWA manifest generation.

const MAX_BASE_PATH_LENGTH = 128;
const SEGMENT = /^[A-Za-z0-9._~-]+$/;

/**
 * Validates and normalizes `SITREP_BASE_PATH`: empty, unset, or `/` (all slashes) returns `''`.
 * Any non-empty value must start with `/`, be at most 128 characters after stripping trailing
 * slashes, and contain only non-empty RFC 3986 unreserved segments (no `.` or `..`).
 * Throws on invalid input so misconfiguration stops the server at startup.
 */
export function parseBasePath(raw: string | undefined): string {
  if (raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (!trimmed.startsWith('/')) {
    throw new Error(`SITREP_BASE_PATH must start with "/": ${JSON.stringify(raw)}`);
  }
  const cleaned = trimmed.replace(/\/+$/, '');
  if (cleaned === '') return '';
  if (cleaned.length > MAX_BASE_PATH_LENGTH) {
    throw new Error(`SITREP_BASE_PATH must be at most ${String(MAX_BASE_PATH_LENGTH)} characters`);
  }
  for (const seg of cleaned.slice(1).split('/')) {
    if (seg === '' || seg === '.' || seg === '..' || !SEGMENT.test(seg)) {
      throw new Error(`SITREP_BASE_PATH has invalid segment ${JSON.stringify(seg)} in ${JSON.stringify(raw)}`);
    }
  }
  return cleaned;
}

/**
 * Validates and normalizes a server URL (`--url`): http(s) origin plus optional clean sub-path,
 * with no credentials, query, fragment, whitespace, control characters, quotes, `$`, or dot-segments.
 * Returns the normalized URL without a trailing slash.
 */
export function parseServerUrl(raw: string): string {
  const invalid = (): Error =>
    new Error(`--url must be http:// or https:// with a host and optional clean path, such as http://192.0.2.10:7487 or https://host.example/sitrep, not "${raw}"`);
  if (!raw || /[\u0000-\u0020\u007f"'`$\\?#]/.test(raw)) throw invalid();
  const schemeMatch = /^https?:\/\//i.exec(raw);
  if (!schemeMatch) throw invalid();
  const rest = raw.slice(schemeMatch[0].length);
  const slash = rest.indexOf('/');
  const rawAuthority = slash === -1 ? rest : rest.slice(0, slash);
  const rawPath = slash === -1 ? '' : rest.slice(slash);
  if (!rawAuthority || rawAuthority.includes('@')) throw invalid();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid();
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw invalid();
  }
  let basePath = '';
  if (rawPath !== '') {
    try {
      basePath = parseBasePath(rawPath);
    } catch {
      throw invalid();
    }
  }
  return `${parsed.origin}${basePath}`;
}

const escapeAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Injects `<meta name="sitrep-base" content="..." />` right after `<head>` so the frontend knows
 * its mounted prefix without touching inline `<script>` elements or CSP hashes.
 */
export function injectBaseMeta(html: string, basePath: string): string {
  const tag = `<meta name="sitrep-base" content="${escapeAttr(basePath)}" />`;
  return html.replace(/<head(\s[^>]*)?>/i, (head) => `${head}\n    ${tag}`);
}

/**
 * Prepares a built HTML entry (`dashboard` or `phone`) for serving under `basePath`: injects
 * `<meta name="sitrep-base">` and rewrites Vite's relative asset URLs (`./` in dashboard, `../` in
 * phone) to explicit `${basePath}/...` paths so nested SPA fallback URLs resolve assets cleanly
 * without rebuilding per prefix or altering inline `<script>` hashes.
 */
export function prepareHtml(html: string, basePath: string, kind: 'dashboard' | 'phone'): string {
  const prefix = escapeAttr(basePath);
  const pattern = kind === 'dashboard' ? /\b(href|src)="\.\//g : /\b(href|src)="\.\.\//g;
  return injectBaseMeta(html, basePath).replace(pattern, (_m, attr: string) => `${attr}="${prefix}/`);
}

/**
 * Builds the phone page's Web App Manifest with explicit paths under `basePath`, avoiding iOS
 * Safari's relative-path quirks when hosted behind a sub-path reverse proxy.
 */
export function buildManifest(basePath: string): string {
  return JSON.stringify(
    {
      name: 'SITREP',
      short_name: 'SITREP',
      id: `${basePath}/phone/`,
      start_url: `${basePath}/phone/`,
      scope: `${basePath}/phone/`,
      display: 'standalone',
      icons: [
        { src: `${basePath}/icon-192.png`, sizes: '192x192', type: 'image/png' },
        { src: `${basePath}/icon-512.png`, sizes: '512x512', type: 'image/png' },
      ],
    },
    null,
    2,
  );
}
