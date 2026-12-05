// The harnesses, once: the name the console calls each by, the app a session of it is answered in, and its maker's logo. The two
// the console has behaviour of its own for, and every other harness SITREP reports or reads traces from, have their own; any
// other name the server accepts is shown by that name, with our generic monitor glyph, never as one of these.
import type { ComponentType } from "react";
import { isHeadlessSurface, isKnownProvider } from "../../../server/src/fleet/protocol";
import { IconMachine, LogoAntigravity, LogoClaude, LogoCopilot, LogoGoose, LogoHermes, LogoOpenAI, LogoOpenCode, LogoPi, LogoQwen } from "./components/Icons";
import { hasMark, type MarkedHarness } from "./marks";
import type { Provider, ProviderName } from "./types";

export interface ProviderInfo {
  /** "Claude", "Codex": the harness in labels and sentences. */
  name: string;
  /** "Claude Code", "Codex": the app a session is answered in. */
  app: string;
  Logo: ComponentType<{ className?: string }>;
}

/** The two harnesses with an entry of their own (protocol Provider). */
export const PROVIDER: Readonly<Record<Provider, ProviderInfo>> = {
  claude: { name: "Claude", app: "Claude Code", Logo: LogoClaude },
  codex: { name: "Codex", app: "Codex", Logo: LogoOpenAI },
};

/**
 * The other harnesses SITREP reports or reads traces from (marks.ts MARKED_HARNESSES), each by its maker's name and mark
 * (components/Icons; the sources in frontend/THIRD_PARTY_NOTICES.md).
 */
const MARKED: Readonly<Record<MarkedHarness, ProviderInfo>> = {
  antigravity: { name: "Antigravity", app: "Antigravity", Logo: LogoAntigravity },
  hermes: { name: "Hermes", app: "Hermes", Logo: LogoHermes },
  opencode: { name: "OpenCode", app: "OpenCode", Logo: LogoOpenCode },
  pi: { name: "Pi", app: "Pi", Logo: LogoPi },
  "github-copilot": { name: "GitHub Copilot", app: "GitHub Copilot", Logo: LogoCopilot },
  "copilot-chat": { name: "GitHub Copilot", app: "GitHub Copilot", Logo: LogoCopilot },
  goose: { name: "Goose", app: "Goose", Logo: LogoGoose },
  "qwen-code": { name: "Qwen Code", app: "Qwen Code", Logo: LogoQwen },
};

/**
 * A harness as the console shows it, for every name the server accepts: its own entry (PROVIDER, MARKED), else its name as
 * reported for its name and its app, and our generic monitor glyph (Icons IconMachine, the glyph for an OS nobody named) for
 * its logo; a place that shows only a logo also shows that name (Chips HarnessName).
 */
export function providerInfo(p: ProviderName): ProviderInfo {
  if (isKnownProvider(p)) return PROVIDER[p];
  return hasMark(p) ? MARKED[p as MarkedHarness] : { name: p, app: p, Logo: IconMachine };
}

export { hasMark };

/**
 * Where a session runs (SessionView.hostSurface: Claude Code's surface, or the Codex thread's originator as Codex writes it), as a
 * label only where it changes what the owner does: where to go to answer it, that nobody can (headless), that it runs detached
 * (background), or that a Codex thread is a Claude Code session's helper (which explains its look-alike name). A terminal is the
 * default and says nothing; a value not listed is shown as sent; an unknown (or blank) surface says nothing.
 */
const SURFACE = new Map<string, string | null>([
  ["terminal", null],
  ["desktop", "Desktop"],
  ["Codex Desktop", "Desktop"],
  ["vscode", "VS Code"],
  ["mobile", "Mobile"],
  ["codex-tui", "CLI"],
  ["Claude Code", "via Claude Code"],
  ["headless", "headless"],
  ["codex_exec", "headless"],
  ["background", "background"],
  // Poly: a Claude Code session it runs through the Agent SDK (claude-reporter's `client`) or a Codex thread its own
  // app-server started (originator `poly`).
  ["poly", "Poly"],
  // Antigravity's `agy acp`: a session an app started over the Agent Client Protocol. Antigravity records no client's name,
  // so the label names the kind of app, never one.
  ["acp", "ACP client"],
]);

export function surfaceLabel(surface: string | null): string | null {
  const value = surface?.trim() ?? "";
  if (value === "") return null;
  return SURFACE.has(value) ? (SURFACE.get(value) ?? null) : value;
}

/**
 * The app a session's person answers it in, in place of a terminal, by its surface: Poly, for a Claude Code session it runs
 * through the Agent SDK and for a Codex thread of its own app-server (which only Poly can answer). Null for any other.
 */
export function appOf(surface: string | null): string | null {
  return surface?.trim() === "poly" ? "Poly" : null;
}

/** Where a session is answered other than from here, as a sentence names it: the app that runs it (appOf), else its terminal. */
export interface Place {
  /** "Poly", or "the terminal". */
  the: string;
  /** "Poly", or "its terminal". */
  its: string;
  /** Whether it is an app rather than a terminal. */
  app: boolean;
}

export function placeOf(surface: string | null): Place {
  const app = appOf(surface);
  return app ? { the: app, its: app, app: true } : { the: "the terminal", its: "its terminal", app: false };
}

/** A place at the start of a sentence: "Poly", or "Its terminal". */
export const capPlace = (where: string): string => where.charAt(0).toUpperCase() + where.slice(1);

/** A run nobody can answer by its surface (`headless`, `codex_exec`, labelled "headless" above): protocol.ts's test. */
export { isHeadlessSurface };
