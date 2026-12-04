// Every shell command the GUI hands out, in one place, from docs/OPERATIONS.md (Add a machine, Troubleshooting, Security,
// Off the LAN, Check a machine): the per-OS fix commands for a machine, the server's own, and Add a machine's steps. A command is
// shown on one row with Copy; the text itself also selects whole on one click.
import type { ReactNode } from "react";
import { IconCheck, IconCopy, osLogo } from "../../components/Icons";
import { useCopy } from "../../components/SessionId";
import "./machines.css";

export type Os = "macos" | "linux";

/** A machine's OS for its commands, from the name its reporter sends (as osLogo reads it): launchd on macOS, systemd otherwise. */
export const osOf = (os: string | null): Os => (/^(macos|mac os|os x|darwin)/i.test(os ?? "") ? "macos" : "linux");

export const OS_NAME: Record<Os, string> = { macos: "macOS", linux: "Linux" };

export interface CommandSpec {
  key: string;
  label: string;
  /** What to know before running it, after the label. */
  note?: string;
  text: string;
}

/** The harnesses Add a machine installs, in its order; each name is the installer's flag (`--opencode`) and the harness's own (protocol ProviderName). */
export const HARNESSES = ["claude", "codex", "antigravity", "opencode", "pi"] as const;
export type Harness = (typeof HARNESSES)[number];

/**
 * Add a machine's one line: get.sh fetched from this server, which serves its own copy at /get.sh, so the line
 * works before any public push, as Rancher's and Teleport's agent installs come from the server they join. It runs as Claude
 * Code and Pi install themselves (`curl -fsSL <url> | sh`, arguments after `sh -s --`): it clones (or updates) ~/sitrep, builds,
 * asks for the admin secret on the terminal, shows the installer's plan and applies it on y (scripts/get.sh).
 */
export const getCommand = (harnesses: readonly Harness[], origin: string): string =>
  `curl -fsSL ${origin}/get.sh | sh -s --${harnesses.map((h) => ` --${h}`).join("")} --url ${origin}`;

/**
 * Add a machine with Codex: its agent tools. Codex takes a plugin's MCP address as written, so the owner adds it:
 * with "Require sign-in to view" off, Codex's own `codex mcp add`; with it on, or not yet known, the block for Codex's config,
 * whose headers helper (kept by `install.ts --codex`) sends the admin secret, which `codex mcp add` cannot set (its HTTP flags
 * are --url and --bearer-token-env-var, codex-rs/cli/src/mcp_cmd.rs:131-161).
 */
export function codexTools(origin: string, signInToView: boolean | null): Pick<CommandSpec, "note" | "text"> {
  const url = `${origin}/api/fleet/mcp`;
  if (signInToView === false) return { text: `codex mcp add sitrep --url ${url}` };
  return { note: "add to ~/.codex/config.toml", text: `[mcp_servers.sitrep]\nurl = "${url}"\nhttp_headers_helper = "/bin/sh ~/.sitrep/codex-mcp-headers.sh"` };
}

/** A refused secret's fix, in the machine's clone: the installer again for the components installed there, each given the secret from stdin. */
export const reinstallCommand = (url: string): string => `npx tsx scripts/install.ts --url ${url} --token-stdin --apply`;

/**
 * Update, in the machine's own clone: pull fast-forward only, install the packages and build every workspace,
 * then the installer with no component named, which acts on the reporters installed here (the Claude plugin, codex-reporter,
 * opencode-reporter, the Pi extension), so no list of the machine's harnesses is needed. No --url: the saved one is kept
 * (install.ts), so an update copied through a tunnel cannot point reporters at localhost. The admin secret already on the
 * machine is kept too (the installer says when there is none, and doctor flags it; reinstallCommand passes one).
 */
const UPDATE = "git pull --ff-only && npm ci && npm run build && npx tsx scripts/install.ts --apply";

/** The fix commands for one machine, run in its clone (OPERATIONS Troubleshooting and Upgrade), for the harnesses it reports. */
export function machineCommands(os: Os, claude: boolean, codex: boolean, antigravity = false): CommandSpec[] {
  const mac = os === "macos";
  const rows: (CommandSpec | false)[] = [
    { key: "check", label: "Check", text: "npx tsx scripts/doctor.ts" },
    { key: "update", label: "Update", text: UPDATE },
    // The installer's `claude plugin update` asks for a restart ("Restart to apply changes"), and Claude Code reads its telemetry
    // settings only when a session starts: each open session is quit and resumed, which keeps its conversation.
    claude && { key: "resume", label: "Then restart each open Claude Code session", note: "quit it, then resume it", text: "claude --resume" },
    codex && { key: "trust", label: "Trust the Codex hooks", text: "npx tsx scripts/install.ts --codex --apply" },
    codex && {
      key: "restart",
      label: "Restart codex-reporter",
      text: mac ? "launchctl kickstart -k gui/$(id -u)/dev.sitrep.codex-reporter" : "systemctl --user restart sitrep-codex-reporter",
    },
    codex && { key: "log", label: "codex-reporter log", text: mac ? "tail -n 50 ~/.sitrep/codex-reporter.log" : "journalctl --user -u sitrep-codex-reporter -e" },
    antigravity && {
      key: "restart-antigravity",
      label: "Restart antigravity-reporter",
      text: mac ? "launchctl kickstart -k gui/$(id -u)/dev.sitrep.antigravity-reporter" : "systemctl --user restart sitrep-antigravity-reporter",
    },
    antigravity && {
      key: "log-antigravity",
      label: "antigravity-reporter log",
      text: mac ? "tail -n 50 ~/.sitrep/antigravity-reporter.log" : "journalctl --user -u sitrep-antigravity-reporter -e",
    },
    // With no component named, the uninstaller too acts on the reporters installed here.
    { key: "uninstall", label: "Uninstall", text: "npx tsx scripts/uninstall.ts --apply" },
  ];
  return rows.filter((r): r is CommandSpec => r !== false);
}

/**
 * The off-LAN tunnel (OPERATIONS Off the LAN), from this page's host: forward the server's port to where it listens, its own
 * loopback when it listens on every address, else its address.
 */
export function tunnelCommand(listen: string, port: number, pageHost: string): string {
  const target = listen === "0.0.0.0" || listen === "::" || listen === "" ? "127.0.0.1" : listen.includes(":") ? `[${listen}]` : listen;
  return `ssh -N -L ${port}:${target}:${port} ${pageHost}`;
}

/** The server's own commands (OPERATIONS Security, Files and services, Off the LAN, Check a machine). */
export function serverCommands(os: Os, listen: string, port: number, pageHost: string): CommandSpec[] {
  const mac = os === "macos";
  const env = "~/.sitrep/server.env";
  const restart = mac ? "launchctl kickstart -k gui/$(id -u)/dev.sitrep.server" : "systemctl --user restart sitrep";
  return [
    { key: "secret", label: "Read the admin secret", text: `sed -n 's/^SITREP_TOKEN=//p' ${env}` },
    {
      // The new secret never sits on a command line (ps shows those): sed only deletes the old line, and the shell's built-in
      // printf appends the new one.
      key: "rotate",
      label: "Rotate the admin secret",
      note: "then install every reporter again",
      text: `sed -i${mac ? " ''" : ""} '/^SITREP_TOKEN=/d' ${env} && printf 'SITREP_TOKEN=%s\\n' "$(openssl rand -hex 24)" >> ${env} && ${restart}`,
    },
    { key: "restart", label: "Restart", text: restart },
    { key: "logs", label: "Log", text: mac ? "tail -n 50 ~/.sitrep/server.log" : "journalctl --user -u sitrep -e" },
    { key: "tunnel", label: "Tunnel from off the LAN", text: tunnelCommand(listen, port, pageHost) },
    { key: "doctor", label: "Check a machine", text: "npx tsx scripts/doctor.ts" },
  ];
}

/** One command on one row: its label (and a note after it), the command, and Copy, which reads Copied or Copy failed a moment. */
export function Command({ label, note, text }: { label?: ReactNode; note?: ReactNode; text: string }) {
  const { state, copy } = useCopy(text);
  const Mark = state === "copied" ? IconCheck : IconCopy;
  return (
    <div className="cmd">
      {label === undefined ? null : (
        <span className="cmd-label">
          {label}
          {note ? <span className="cmd-note">{note}</span> : null}
        </span>
      )}
      <code className="cmd-text">{text}</code>
      <span className="cmd-copy">
        <button type="button" className="ui-button ui-button--icon" aria-label={typeof label === "string" ? `Copy: ${label}` : "Copy"} title="Copy" onClick={copy}>
          <Mark />
        </button>
        <span className="cmd-state" aria-live="polite">
          {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : ""}
        </span>
      </span>
    </div>
  );
}

/** macOS or Linux, as two pressed-or-not buttons with the OS logos. */
export function OsPicker({ value, onChange, label }: { value: Os; onChange: (os: Os) => void; label: string }) {
  return (
    <div className="ui-segment-options" role="group" aria-label={label}>
      {(["macos", "linux"] as const).map((os) => (
        <button key={os} type="button" aria-pressed={value === os} onClick={() => onChange(os)}>
          {osLogo(OS_NAME[os])}
          {OS_NAME[os]}
        </button>
      ))}
    </div>
  );
}
