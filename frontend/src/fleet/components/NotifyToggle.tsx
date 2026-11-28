import { useId } from "react";
import type { NotifyAvailability } from "../attention";

/**
 * What the switch can show: the in-page notices' states (attention.ts), and two that only the phone page's pushed notices have
 * (phone/push.ts): iOS Safari outside a Home Screen app, and a browser not signed in.
 */
export type SwitchState = NotifyAvailability | "home-screen" | "signed-out";

/** Why the switch is missing, in a few words. Plain HTTP is the usual one: Settings then gives the tunnel to localhost. */
const WHY: Record<Exclude<SwitchState, "on" | "off">, string> = {
  insecure: "Needs HTTPS or localhost",
  "home-screen": "Add to Home Screen to turn on",
  unsupported: "Not supported in this browser",
  blocked: "Blocked in this browser's site settings",
  "signed-out": "Sign in to turn on",
};

/** Browser notifications for this browser on one row: the switch, or why the browser cannot have them. */
export function NotifyToggle({ availability, onToggle }: { availability: SwitchState; onToggle: () => void }) {
  const id = useId();
  const usable = availability === "on" || availability === "off";
  return (
    <div className="ui-field-row">
      {/* A label, so a tap on the word toggles the switch as one on the switch does (a button is labelable). */}
      <label htmlFor={usable ? id : undefined}>Notifications</label>
      {usable ? <button id={id} type="button" className="ui-switch" role="switch" aria-checked={availability === "on"} onClick={onToggle} /> : <span className="ui-switch-desc">{WHY[availability]}</span>}
    </div>
  );
}
