// Mounted sub-path injected by the server in `<meta name="sitrep-base" content="/sitrep" />` (empty when mounted at root).

function readBasePath(): string {
  if (typeof document === "undefined") return "";
  const raw = document.querySelector<HTMLMetaElement>('meta[name="sitrep-base"]')?.content?.trim() ?? "";
  if (raw === "" || raw === "/") return "";
  const cleaned = raw.replace(/\/+$/, "");
  if (!cleaned.startsWith("/") || cleaned.startsWith("//")) return "";
  return cleaned;
}

/** Mounted sub-path without a trailing slash (`""` at root, `"/sitrep"` under `/sitrep`). */
export const BASE_PATH = readBasePath();

/** Origin plus mounted sub-path, for install, reinstall, and MCP commands shown in the UI. */
export const APP_ORIGIN = typeof window === "undefined" ? BASE_PATH : `${window.location.origin}${BASE_PATH}`;

/** Prefixes a server-relative path (`"/api/fleet"`, `"/sw.js"`, `"/favicon.svg"`) with `BASE_PATH`. */
export const withBase = (path: string): string => `${BASE_PATH}${path}`;
