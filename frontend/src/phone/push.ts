// The phone page's Notifications switch: this browser's Web Push subscription, kept by the server under this
// sign-in, so a session that starts needing you is pushed to the device even with no page open. Turning it on asks for the
// permission in the tap itself (iOS requires it), then subscribes with the server's key, then gives the server the
// subscription: claudecodeui's order (useWebPush.ts:52-82) and Uptime Kuma's (Webpush.vue:60-80). On every load and after every
// sign-in a subscription the browser holds is given to the server again, unless the server's key has changed since it was made
// (a replaced database), when it is dropped instead, as Collie checks (web/src/lib/push.ts:129-170).
import { useCallback, useEffect, useRef, useState } from "react";
import type { SwitchState } from "../fleet/components/NotifyToggle";
import { respondApi } from "../fleet/respondApi";
import type { RespondMe } from "../fleet/types";
import { failure } from "../fleet/views/settings/api";

/** A base64url VAPID key as the bytes `pushManager.subscribe` takes. */
function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const b64 = key.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(key.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

const sameBytes = (a: ArrayBuffer, b: Uint8Array): boolean => a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);

/** This page's service worker once it is active (main.tsx registers /sw.js): subscribing needs an active worker, and
 *  `ready` waits for one, where `getRegistration()` can return none or an installing one on a first load (MDN, PushManager). */
const registration = (): Promise<ServiceWorkerRegistration> => navigator.serviceWorker.ready;

export interface PushPref {
  /** The switch's state, or null for no switch at all: the server has no admin secret, or has not yet said who is signed in. */
  availability: SwitchState | null;
  toggle: () => void;
  /** "Could not turn notifications on: <reason>" (or off) after a refused or failed try; null otherwise. */
  error: string | null;
}

export function usePushPref(me: RespondMe | null): PushPref {
  const [permission, setPermission] = useState<NotificationPermission | null>(() => (typeof Notification === "undefined" ? null : Notification.permission));
  // The server took this browser's subscription in this load: the switch is on.
  const [taken, setTaken] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);

  const signedIn = me?.signedIn === true;
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone;
  const pushable = "serviceWorker" in navigator && "PushManager" in window && permission !== null;
  let availability: SwitchState | null;
  if (!me || me.open) availability = null;
  else if (!window.isSecureContext) availability = "insecure";
  else if (!("PushManager" in window) && standalone === false) availability = "home-screen";
  else if (!pushable) availability = "unsupported";
  else if (permission === "denied") availability = "blocked";
  else if (!signedIn) availability = "signed-out";
  else availability = taken ? "on" : "off";

  // On load and after each sign-in, while the permission stands: the subscription this browser holds, given to the server again.
  const check = pushable && signedIn && permission === "granted";
  useEffect(() => {
    setTaken(false);
    setError(null);
    if (!check) return;
    let stale = false;
    void (async () => {
      const sub = await (await registration()).pushManager.getSubscription();
      if (!sub) return;
      const held = sub.options?.applicationServerKey;
      if (held && !sameBytes(held, keyBytes((await respondApi.pushKey()).publicKey))) {
        await sub.unsubscribe();
        return;
      }
      await respondApi.pushOn(sub.toJSON());
      if (!stale) setTaken(true);
    })().catch((err: unknown) => {
      if (!stale) setError(`Could not turn notifications on: ${failure(err)}`);
    });
    return () => {
      stale = true;
    };
  }, [check]);

  const toggle = useCallback(() => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    const on = !taken;
    const change = on
      ? (async () => {
          // Asked first, before anything is awaited, so the prompt follows the tap.
          const granted = await Notification.requestPermission();
          setPermission(granted);
          if (granted !== "granted") return false;
          const { publicKey } = await respondApi.pushKey();
          const sub = await (await registration()).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
          await respondApi.pushOn(sub.toJSON());
          return true;
        })()
      : (async () => {
          const sub = await (await registration()).pushManager.getSubscription();
          if (sub) {
            await respondApi.pushOff(sub.endpoint);
            await sub.unsubscribe();
          }
          return false;
        })();
    change
      .then(setTaken, (err: unknown) => setError(`Could not turn notifications ${on ? "on" : "off"}: ${failure(err)}`))
      .finally(() => {
        busy.current = false;
      });
  }, [taken]);

  return { availability, toggle, error };
}
