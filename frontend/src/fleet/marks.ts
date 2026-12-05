// Which harnesses the console draws by their maker's mark (provider.ts draws them), with no React, so the Graph's layout worker
// can ask too.
import { isKnownProvider } from "../../../server/src/fleet/protocol";
import type { ProviderName } from "./types";

/**
 * The harnesses beyond Claude and Codex with a mark of their own, by the provider name their reporter sends (`<name>-reporter`)
 * or, for an app that sends traces, the name the server makes of its `service.name` (server otel.ts).
 */
export const MARKED_HARNESSES = ["antigravity", "hermes", "opencode", "pi", "github-copilot", "copilot-chat", "goose", "qwen-code"] as const;
export type MarkedHarness = (typeof MARKED_HARNESSES)[number];

const MARKED: ReadonlySet<string> = new Set(MARKED_HARNESSES);

/** A harness with its maker's mark, which says which harness it is wherever it is drawn: no name need stand beside it. */
export const hasMark = (p: ProviderName): boolean => isKnownProvider(p) || MARKED.has(p);
