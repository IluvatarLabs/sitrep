// The phone page, /phone/: Needs you, then the ask, the answer and what happened, on a page of its own, not
// the console at phone width. It reads the dashboard's state and stream (useFleet), answers through the same
// routes with the answer panel's own body (components/Respond AnswerBody), so the first answer wins and the outcome it shows
// is the dashboard's. The address picks the view: `#/` (or none) the list, `#/s/<id>` one session's ask (route.ts). Behind
// the view gate it is the sign-in alone, as the dashboard is. Its notices are pushed (push.ts). Styles: phone.css.
import "../fleet/ui/tokens.css";
import "../fleet/ui/ui.css";
import "../fleet/shell/shell.css";
import { useCallback, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { hashFor, sessionIn } from "../route";
import { needYouCount, useTitleCount } from "../fleet/attention";
import { ClaimControl, Claimed } from "../fleet/components/Claim";
import { NotifyToggle } from "../fleet/components/NotifyToggle";
import { AnswerBody, askHead } from "../fleet/components/Respond";
import { NoSecretNote, SignInScreen, SignInSection } from "../fleet/components/SignIn";
import { machineLabels } from "../fleet/groups";
import { LostStrip } from "../fleet/shell/Bar";
import { Mark } from "../fleet/shell/Mark";
import type { FleetState } from "../fleet/store";
import { APP_NAME } from "../fleet/types";
import { Dots } from "../fleet/ui/Dots";
import { MidCut } from "../fleet/ui/MidCut";
import { Panel } from "../fleet/ui/Panel";
import { Station } from "../fleet/ui/Station";
import { Title } from "../fleet/ui/Title";
import { useFleet } from "../fleet/useFleet";
import { useNow } from "../fleet/useNow";
import { RespondProvider, useLastSeen, useRespond } from "../fleet/useRespond";
import { useTheme } from "../fleet/useTheme";
import { ListHead, Model } from "../fleet/views/now/controls";
import { WaitClock } from "../fleet/views/now/NeedsYou";
import { queuedWord, queueItems, type QueueItem } from "../fleet/views/now/queue";
import { usePushPref } from "./push";
import "./phone.css";

/** The address, followed through links, Back and Forward. */
const onHash = (change: () => void) => {
  addEventListener("hashchange", change);
  return () => removeEventListener("hashchange", change);
};
const useHash = (): string => useSyncExternalStore(onHash, () => location.hash);

/** Back to the list, as following its link does. */
const toList = () => {
  location.hash = hashFor("now");
};

/** One ask waiting, as one link to it: the wait, who asks, what and on what, its words, who claimed it or that it is queued. */
function Row({ item, now, machine }: { item: QueueItem; now: number; machine: string }) {
  const { s } = item;
  const after = [s.claim ? <Claimed key="claim" claim={s.claim} /> : null, queuedWord(item)];
  return (
    <li>
      <a className="phone-row" href={hashFor("session", s.id)}>
        <span className="phone-row-head">
          <Station kind="needs-you" size={14} />
          <span className="phone-clock">
            <WaitClock since={item.since} now={now} />
          </span>
          <b className="phone-who">
            <Title text={item.who} />
          </b>
        </span>
        <Dots className="phone-meta is-oneline" items={[item.kind, <Model key="model" provider={s.provider} m={item.loop} />, machine]} />
        {item.text ? <span className="phone-text">{item.text}</span> : null}
        {after.some(Boolean) ? <Dots className="phone-meta" items={after} /> : null}
      </a>
    </li>
  );
}

/** The Notifications switch or why it is unavailable, a refusal under it, then the sign-in or that the server has no secret. */
function Foot() {
  const me = useRespond()?.me ?? null;
  const push = usePushPref(me);
  // Nothing until the server has said who is signed in, as the sign-in itself shows nothing until then.
  if (!me) return null;
  return (
    <footer className="phone-foot">
      {push.availability ? <NotifyToggle availability={push.availability} onToggle={push.toggle} /> : null}
      {push.error ? (
        <p className="signin-error" role="alert">
          {push.error}
        </p>
      ) : null}
      {me.open ? <NoSecretNote /> : <SignInSection />}
    </footer>
  );
}

/** Needs you: every open ask of every live session, in the queue's order, counted by session as every needs-you count is. */
function List({ fleet, now }: { fleet: FleetState; now: number }) {
  const all = useMemo(() => Object.values(fleet.sessions), [fleet.sessions]);
  const labels = useMemo(() => machineLabels([...fleet.machines.map((m) => ({ machine: m })), ...all]), [fleet.machines, all]);
  const items = queueItems(all);
  return (
    <>
      <main className="phone-main">
        <ListHead id="phone-needs-h" title="Needs you" count={new Set(items.map((x) => x.s.id)).size} />
        <ol className="phone-rows" aria-labelledby="phone-needs-h">
          {items.map((item) => (
            <Row key={item.key} item={item} now={now} machine={labels.get(item.s.machine.id) ?? item.s.machine.name} />
          ))}
        </ol>
      </main>
      <Foot />
    </>
  );
}

/**
 * One session's ask in the docked panel, its body the answer panel's. A session that leaves while it is open stays as last
 * seen, with its receipt (useLastSeen); one this page never held is not live.
 */
function Ask({ id, fleet, now }: { id: string; fleet: FleetState; now: number }) {
  const { s } = useLastSeen(fleet.sessions, id);
  const titleId = useId();
  // Escape means nothing on a phone's docked panel; the body still sets what it would do first.
  const escape = useRef<() => boolean>(() => false);
  const [feedOpen, setFeedOpen] = useState(true);
  const back = { label: "Needs you", onBack: toList };
  if (!s) {
    return (
      <Panel title={<MidCut text={id} />} titleId={titleId} onClose={toList} back={back} className="phone-ask">
        <p className="phone-gone">This session is not live.</p>
      </Panel>
    );
  }
  const { title, where } = askHead(s);
  const sub = (
    <div className="phone-sub">
      <Dots items={where} />
      <ClaimControl s={s} />
    </div>
  );
  return (
    <Panel title={title} titleId={titleId} sub={sub} onClose={toList} back={back} className="answer phone-ask">
      <AnswerBody key={s.id} s={s} now={now} serverFeedOn={fleet.settings.activityFeed} escape={escape} feedOpen={feedOpen} onFeedOpen={setFeedOpen} />
    </Panel>
  );
}

function Phone({ fleet }: { fleet: FleetState }) {
  const now = useNow();
  const id = sessionIn(useHash());
  // The stream is lost, or the first load failed: the strip says so, as the dashboard's does (FleetApp `lost`).
  const lost = fleet.phase === "disconnected" || (fleet.phase === "loading" && fleet.error !== null);
  let view;
  if (fleet.phase === "loading") {
    view = (
      <main className="phone-main">
        <p className="shell-connecting">Connecting…</p>
      </main>
    );
  } else if (id !== null) {
    view = (
      <main className="phone-main">
        <Ask id={id} fleet={fleet} now={now} />
      </main>
    );
  } else view = <List fleet={fleet} now={now} />;
  return (
    <div className="shell">
      <header className="phone-band">
        <Mark />
        {APP_NAME}
      </header>
      <div role="status">{lost ? <LostStrip loaded={fleet.server !== null} /> : null}</div>
      {view}
    </div>
  );
}

export function PhoneApp() {
  // A sign-in at the view gate starts the fleet over (useFleet).
  const [attempt, setAttempt] = useState(0);
  const fleet = useFleet(attempt);
  useTheme();
  useTitleCount(APP_NAME, needYouCount(fleet.sessions));
  // A session as the live fleet has it, and the server's clock, for the answer's receipt (RespondProvider), as FleetApp gives them.
  const liveRef = useRef(fleet);
  liveRef.current = fleet;
  const liveSession = useCallback((sid: string) => (Object.hasOwn(liveRef.current.sessions, sid) ? liveRef.current.sessions[sid]! : null), []);
  const serverNow = useCallback(() => liveRef.current.serverTime, []);
  return (
    <div className="phone">
      <RespondProvider settingsOn={fleet.settings.respond && fleet.settings.activityFeed} liveSession={liveSession} serverNow={serverNow}>
        {fleet.gated ? <SignInScreen onSignedIn={() => setAttempt((n) => n + 1)} /> : <Phone fleet={fleet} />}
      </RespondProvider>
    </div>
  );
}
