// Add a machine, on the one panel: pick the OS and the harnesses, then the numbered steps with Copy: the one line that fetches
// get.sh from this server and installs the picked harnesses pointed at this page's origin, then what each needs after it
// (OPERATIONS Add a machine). It watches the live machine list and says when a new machine reports.
import { useEffect, useId, useState } from "react";
import type { SettingsBody } from "../../../../../server/src/fleet/protocol";
import { IconCheck } from "../../components/Icons";
import { APP_ORIGIN } from "../../base";
import { providerInfo } from "../../provider";
import type { MachineView } from "../../types";
import { Panel } from "../../ui/Panel";
import { getJson } from "../settings/api";
import { codexTools, Command, getCommand, HARNESSES, OsPicker, type Harness, type Os } from "./commands";

/** The machine being added is most often the one the browser runs on. */
const browserOs = (): Os => (/Mac/i.test(navigator.userAgent) ? "macos" : "linux");

/** "Require sign-in to view", read once when the panel opens; null while unknown, and when the read fails. */
function useSignInToView(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    getJson<SettingsBody>("/settings").then(
      (body) => current && setOn(body.settings.requireSignInToView),
      () => undefined, // Unknown stays unknown: the Codex step's block works either way.
    );
    return () => {
      current = false;
    };
  }, []);
  return on;
}

export function AddMachine({ machines, onClose }: { machines: readonly MachineView[]; onClose: () => void }) {
  const titleId = useId();
  const harnessId = useId();
  const [os, setOs] = useState<Os>(browserOs);
  // Claude Code and Codex start picked, as before; Antigravity, OpenCode and Pi, which fewer machines run, unpicked.
  const [picked, setPicked] = useState<Record<Harness, boolean>>({ claude: true, codex: true, antigravity: false, opencode: false, pi: false });
  const signInToView = useSignInToView();
  // The machines already known when the panel opened: the first one that is not is the new machine.
  const [known] = useState(() => new Set(machines.map((m) => m.id)));
  const arrived = machines.find((m) => !known.has(m.id));
  const { claude, codex, antigravity, opencode, pi } = picked;
  const origin = APP_ORIGIN;
  return (
    <Panel modal title="Add a machine" titleId={titleId} onClose={onClose} className="mc-add">
      <div className="mc-add-body">
        <div className="ui-field-row">
          <span>OS</span>
          <OsPicker value={os} onChange={setOs} label="OS" />
        </div>
        <div className="ui-field-row">
          <span id={harnessId}>Harness</span>
          <div className="ui-segment-options" role="group" aria-labelledby={harnessId}>
            {HARNESSES.map((p) => {
              // Each named and marked as its cards show it.
              const { Logo, app } = providerInfo(p);
              // The last one picked stays picked.
              const only = picked[p] && HARNESSES.every((q) => q === p || !picked[q]);
              return (
                <button key={p} type="button" aria-pressed={picked[p]} disabled={only} onClick={() => setPicked({ ...picked, [p]: !picked[p] })}>
                  <Logo />
                  {app}
                </button>
              );
            })}
          </div>
        </div>
        <ol className="mc-steps">
          <li>
            <Command text={getCommand(HARNESSES.filter((p) => picked[p]), origin)} />
            <span className="mc-step-note">Asks for the admin secret (not shown as you type), shows its plan, and applies on y</span>
          </li>
          {codex ? (
            <li className="mc-step-text">
              Codex hooks: <span className="mc-dim">trusted by the installer</span>
            </li>
          ) : null}
          {/* Linger keeps a user service running after logout: codex-reporter, opencode-reporter and antigravity-reporter each run as one. */}
          {(codex || opencode || antigravity) && os === "linux" ? (
            <li>
              <Command text="loginctl enable-linger $USER" />
            </li>
          ) : null}
          {/* A Claude Code session reads its telemetry settings only at start: one already open is restarted, as /reload-plugins won't do. */}
          {claude ? (
            <li>
              <Command label="Claude sessions already open" note="quit each, then resume it" text="claude --resume" />
            </li>
          ) : null}
          {/* Pi loads a changed extension at /reload (pi docs/extensions.md:9): a session already open reports after it. */}
          {pi ? (
            <li>
              <Command label="Pi sessions already open" note="run it in each" text="/reload" />
            </li>
          ) : null}
          {codex ? (
            <li>
              <Command label="Codex agent tools" {...codexTools(origin, signInToView)} />
            </li>
          ) : null}
        </ol>
        <p className="mc-wait" role="status">
          {arrived ? (
            <>
              <IconCheck />
              {`${arrived.name} reported`}
            </>
          ) : (
            "Waiting for the first report…"
          )}
        </p>
      </div>
    </Panel>
  );
}
