// The message box at the foot of the answer panel and the session page: a new message, a reply in place of an open ask's
// answer (only where the ask allows one), or one of the commands the session's harness takes from the dashboard (respond.ts
// COMMANDS): /clear after a confirmation, and /compact. A harness with no native /clear is offered /compact only.
// Styles: shell/answer.css.
import { useState, type KeyboardEvent } from "react";
import { isKnownProvider } from "../../../../server/src/fleet/protocol";
import { appOf, placeOf } from "../provider";
import { ASK_WORD, COMMANDS, type CantReason, type SlashCommand } from "../respond";
import type { AskKind, ProviderName } from "../types";
import { useRespond } from "../useRespond";
import { NO_SECRET_WHY } from "./SignIn";

/** The commands a session's harness takes from the dashboard (respond COMMANDS); none for a harness the console has no entry for. */
export const commandsOf = (p: ProviderName): readonly SlashCommand[] => (isKnownProvider(p) ? COMMANDS[p] : []);

/**
 * Where a session that can't take this from here is answered, one line, with why on hover: answering is off, or the session
 * is answered in the Codex app, in Poly (a Codex thread of Poly's own app-server, provider appOf), or in its terminal (a
 * `claude -p` run takes no answers at all). A harness the console has no entry
 * for is answered in its own app: one whose reporter takes its asks but has no limit to name (`managed`: OpenCode)
 * takes no message from here; any other (`observe-only`: Hermes, Pi; or one whose answers cannot reach it) is only observed.
 * On a server with no admin secret answering is off for want of one, not by a setting: OffNote says that on hover instead.
 */
function offWords(edge: "off" | "cant", reason: CantReason, machine: string, app: string, provider: ProviderName, surface: string | null): { head: string; why: string } {
  if (edge === "off") return { head: "Answering is off", why: "The server's answering or activity feed setting, or this session's respond option, is off." };
  if (!isKnownProvider(provider)) {
    const why = reason === "managed" ? `The dashboard answers this ${app} session's permission requests and questions; messages are typed in ${app}.` : `The dashboard observes ${app} sessions; it does not answer them.`;
    // `agy acp` runs for an app that names itself nowhere Antigravity keeps (provider SURFACE "ACP client").
    if (provider === "antigravity" && surface?.trim() === "acp") return { head: "Answer in the app that started it", why: `It runs in agy acp, started by an app over the Agent Client Protocol, which Antigravity does not record. ${why}` };
    return { head: `Answer in ${app}`, why };
  }
  // Where the session is answered instead: its terminal, or the app that runs it (provider placeOf: Poly).
  const place = placeOf(surface);
  switch (reason) {
    case "outdated": {
      // The Update command's installer runs `claude plugin update`, which asks for a restart ("Restart to apply changes"); a
      // resumed session loads the new plugin whichever copy its build reads.
      const restart = provider === "claude" ? `restart (resume) that ${app} session` : "restart codex-reporter";
      return { head: `Answer in ${place.its}`, why: `Its reporter is older than the server supports: an answer from here never reaches it, and a message's result never comes back. Run the Update command Machines gives for ${machine}, then ${restart}.` };
    }
    case "desktop-app":
      return { head: "Answer in the Codex app", why: "A Codex desktop-app local project runs in the app's own app-server, so only the app can answer it." };
    case "observe-only": {
      const there = appOf(surface);
      if (there) return { head: `Answer in ${there}`, why: `It runs in ${there}'s own Codex app-server, outside ${machine}'s Codex daemon, so only ${there} can answer it.` };
      return { head: "Answer in its terminal", why: `It runs outside ${machine}'s Codex daemon (a desktop-app local project, an excluded CLI run, or codex exec).` };
    }
    case "managed":
      return { head: `Answer in ${place.its}`, why: `${app} doesn't run the reporter's permission hooks on this computer; questions and messages still work from here.` };
    case "print":
      return { head: "claude -p takes no answers", why: "It runs headless, with nobody to answer." };
    case "old":
      return { head: `Answer in ${place.its}`, why: "Its reporter has not said yet whether it takes answers." };
  }
}

/** The note in place of the message box when answering is off or the session can't be answered from here. */
export function OffNote({ edge, reason, machine, app, provider, surface }: { edge: "off" | "cant"; reason: CantReason; machine: string; app: string; provider: ProviderName; surface: string | null }) {
  // A server with no admin secret (RespondMe.open) has no sign-in to answer under: the top bar's words for it (SignIn NoSecretNote).
  const noSecret = useRespond()?.me?.open === true;
  const { head, why } = offWords(edge, reason, machine, app, provider, surface);
  return (
    <div className="compose-off" title={edge === "off" && noSecret ? NO_SECRET_WHY : why}>
      <b>{head}</b>
    </div>
  );
}

/** The typed text as the command list reads it: its slash word (null for plain text), whether that names a command, and the commands it starts. */
function readSlash(text: string, commands: readonly SlashCommand[]): { word: string | null; known: boolean; matches: SlashCommand[] } {
  if (!text.startsWith("/")) return { word: null, known: false, matches: [] };
  const word = text.split(/\s/)[0] ?? "";
  const known = commands.some((c) => c.name === word);
  // The list offers completions only while the word is being typed: not once it names a command or has words after it.
  const matches = known || text.includes(" ") ? [] : commands.filter((c) => c.name.startsWith(word));
  return { word, known, matches };
}

function placeholderFor(pending: AskKind | null, name: string): string {
  if (pending === "question") return "Chat about this";
  if (pending !== null) return "Reply instead";
  return `Message ${name}, or type / for a command`;
}

/** The confirmation /clear needs before it goes: it starts the session over. */
function ClearConfirm({ name, onCancel, onClear }: { name: string; onCancel: () => void; onClear: () => void }) {
  return (
    <div className="compose-confirm" role="alertdialog" aria-label="Run /clear?">
      <span>
        <b>Run /clear?</b> {name} starts a new session with empty context.
      </span>
      <span className="compose-acts">
        <button className="ui-button" type="button" onClick={onCancel}>
          Cancel
        </button>
        <button className="ui-button ui-button--danger" type="button" autoFocus onClick={onClear}>
          Run /clear
        </button>
      </span>
    </div>
  );
}

/** The completions for a half-typed command, above the box; `others` says where the rest are sent. */
function CommandList({ matches, highlight, onChoose, others }: { matches: SlashCommand[]; highlight: number; onChoose: (name: string) => void; others: string }) {
  const option = (c: SlashCommand, on: boolean) => (
    <button key={c.name} type="button" role="option" aria-selected={on} className="compose-command" onClick={() => onChoose(c.name)}>
      <span className="compose-command-name">{c.name}</span>
      <span className="compose-command-desc">{c.desc}</span>
    </button>
  );
  return (
    <div className="compose-commands" role="listbox" aria-label="Commands">
      {matches.map((c, i) => option(c, i === highlight))}
      <div className="compose-commands-foot">{others}</div>
    </div>
  );
}

export interface ComposeProps {
  /** The session's name, and the loop a message goes to. */
  name: string;
  /** Where it runs (SessionView.hostSurface), which says where a command this box can't send is typed instead. */
  surface: string | null;
  agent: string;
  /** The commands this session's provider takes from the dashboard. */
  commands: readonly SlashCommand[];
  /** The open ask a message would replace, when its form shows and the ask allows a reply; null otherwise. */
  pending: AskKind | null;
  busy: boolean;
  error: string | null;
  draft: string;
  onDraft: (t: string) => void;
  onSend: (text: string) => void;
  /** /clear waits for this confirmation. */
  confirmClear: boolean;
  onConfirmClear: (on: boolean) => void;
}

export function Compose(props: ComposeProps) {
  const { name, pending, commands, draft, busy } = props;
  const [highlight, setHighlight] = useState(0);
  const { word, known, matches } = readSlash(draft, commands);
  const hint = placeholderFor(pending, name);
  // A session an app runs has no terminal, and what that app sends on is the app's own (Poly passes a typed command on, but not
  // one Claude Code keeps for its terminal), so the words for it hold of any app.
  const inApp = placeOf(props.surface).app;

  // One line above the box at most: the confirmation, else what is wrong with the command typed, else what a reply does.
  let note = null;
  if (props.confirmClear) {
    const clear = () => {
      props.onConfirmClear(false);
      props.onSend("/clear");
    };
    note = <ClearConfirm name={name} onCancel={() => props.onConfirmClear(false)} onClear={clear} />;
  } else if (word && !known && draft.length > 1 && matches.length === 0) {
    const sendable = commands.map((c) => c.name).join(" and ");
    note = (
      <div className="compose-error">
        {word} {inApp ? "can't be sent from here" : "runs only in the terminal"}. From here you can send {sendable}.
      </div>
    );
  } else if (known && draft.trim() !== word) {
    note = (
      <div className="compose-error">
        {word} takes nothing after it from here. Send {word} on its own{inApp ? "" : ", or use the terminal"}.
      </div>
    );
  } else if (pending && draft.trim() && !word) {
    note = (
      <div className="compose-warn">
        Sending this closes the {ASK_WORD[pending]} without an answer and gives {props.agent} your message instead, as "Chat about this" does.
      </div>
    );
  }

  const edit = (text: string) => {
    props.onDraft(text);
    setHighlight(0);
  };
  const send = () => {
    const text = draft.trim();
    if (!text || busy) return;
    if (text.startsWith("/")) {
      const command = commands.find((c) => c.name === text);
      // Anything else typed after a slash is not sent from here; the line above the box says where it goes.
      if (!command) return;
      if (command.command === "clear") return props.onConfirmClear(true);
    }
    props.onSend(text);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const listShown = matches.length > 0;
    if (listShown && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setHighlight((n) => (n + step + matches.length) % matches.length);
    } else if (listShown && (e.key === "Tab" || e.key === "Enter")) {
      e.preventDefault();
      edit(matches[Math.min(highlight, matches.length - 1)]!.name);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="compose">
      {matches.length > 0 && !props.confirmClear ? <CommandList matches={matches} highlight={highlight} onChoose={edit} others={inApp ? "Other commands can't be sent from here." : "Other commands are terminal-only."} /> : null}
      {note}
      {props.error ? (
        <div className="compose-error" role="alert">
          {props.error}
        </div>
      ) : null}
      {/* The hint again while the box is empty, for the phone page's copy that holds the box open in WebKit (phone.css). */}
      <div className="compose-row" data-hint={draft ? undefined : hint}>
        <textarea
          className="compose-box"
          aria-label={`Message to ${name}`}
          placeholder={hint}
          rows={1}
          value={draft}
          data-keeps-tab={matches.length > 0 ? "" : undefined}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button className="ui-button ui-button--primary" type="button" disabled={!draft.trim() || busy} onClick={send}>
          Send
        </button>
      </div>
    </div>
  );
}
