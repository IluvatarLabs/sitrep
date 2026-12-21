// Notices to the owner's devices: one Web Push message when a session starts needing its owner, by the in-page
// notice's rule and in its words (frontend attention.ts:91-145), sent to every device a live sign-in turned them on for, through the
// browser's own push service and encrypted to the device (web-push 4.0.0). The server's VAPID key pair and the subscriptions live
// in the database, so a backup keeps them working together (Uptime Kuma's practice, server/server.js:1318-1325). An endpoint is a
// capability: it is never logged, nor a send's error object, which holds it (web-push src/web-push-error.js:2,9). web-push loads
// on its first use (Node's `import()`, whose modules Node caches), not at start, where it costs a server that never sends a notice
// its memory: at the phone's first ask for the key, or the first notice with a device to send to.
import type { VapidKeys } from 'web-push';
import { digest } from './auth.js';
import type { Fleet } from './fleet.js';
import { needsYou, noticeWhere, type PushSubscriptionBody, type SessionView } from './protocol.js';
import { SIGN_IN_MAX_AGE_MS } from './respondRoutes.js';
import type { Logger } from '../logger.js';

/** The settings key that holds the server's VAPID key pair, made the first time it is needed. */
const VAPID_KEY = 'push_vapid';
/** Who sends, to the push services: the project's own address, as Uptime Kuma names its own (Webpush.js:18). */
const SUBJECT = 'https://github.com/IluvatarLabs/sitrep';
/**
 * Held up to 6 hours for a phone that is briefly off, and sent at once: with `normal` urgency Android holds a push until its next
 * Doze window (AltanS/collie@f582ea8 bridge/push.ts:131-155).
 */
const SEND = { TTL: 21_600, urgency: 'high' } as const;
/** The longest endpoint taken; each key is base64url without padding, as PushSubscription.toJSON() writes it (W3C Push API). */
const MAX_ENDPOINT = 2048;
const KEY = /^[A-Za-z0-9_-]{1,200}$/;

/** An endpoint as a subscription must name one: an `https:` URL of at most MAX_ENDPOINT characters; null for anything else. */
function endpointOf(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > MAX_ENDPOINT) return null;
  try {
    return new URL(v).protocol === 'https:' ? v : null;
  } catch {
    return null;
  }
}

/** A browser's subscription (PushSubscriptionBody), any other member ignored; null when it is not one. */
function parseSubscription(v: unknown): PushSubscriptionBody | null {
  const body = (v ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } | null };
  const endpoint = endpointOf(body.endpoint);
  const { p256dh, auth } = body.keys ?? {};
  const key = (k: unknown): k is string => typeof k === 'string' && KEY.test(k);
  return endpoint !== null && key(p256dh) && key(auth) ? { endpoint, keys: { p256dh, auth } } : null;
}

/**
 * The notices. One goes on the transition of a session to needing you (protocol needsYou), seen in the view each `session`
 * broadcast carries (Fleet.broadcastSession), so a report, an ask opening or closing and a setting all reach it. What is true at
 * start is the baseline, a session first seen needing you after it is a transition, and one that leaves the live set is forgotten,
 * all as the page's notices (attention.ts:100,121-131). A send never holds up the stream and is never retried.
 */
export class PushSender {
  /** Whether each live session needed you when last seen, by id. */
  private readonly needs = new Map<string, boolean>();
  private vapid: VapidKeys | null = null;

  constructor(
    private readonly fleet: Fleet,
    private readonly token: string | null,
    private readonly logger: Logger,
    private readonly basePath = '',
  ) {
    // A new admin secret ended every sign-in by no longer matching it, though their rows stay; the subscriptions bound to the old
    // secret go now, and with no secret every one does.
    for (const { endpoint, bound } of fleet.db.pushBindings()) if (token === null || bound !== this.bindingOf(endpoint)) fleet.db.dropPushSubscription(endpoint);
    for (const view of fleet.liveViews()) this.needs.set(view.id, needsYou(view));
  }

  /** A subscription's binding to the admin secret: the construction of a sign-in's own key (respondRoutes.ts `keyOf`). */
  private bindingOf(endpoint: string): string {
    return digest(`${this.token ?? ''}\u0000${endpoint}`);
  }

  /**
   * The server's key pair: the stored one, else one made and stored now. web-push is loaded first, so the rest runs without a
   * pause: callers that arrive together share one pair.
   */
  private async keys(): Promise<VapidKeys> {
    const { generateVAPIDKeys } = await import('web-push');
    if (this.vapid) return this.vapid;
    const stored = this.fleet.db.getSetting(VAPID_KEY);
    if (stored === null) {
      const { publicKey, privateKey } = generateVAPIDKeys();
      this.fleet.db.setSetting(VAPID_KEY, JSON.stringify({ publicKey, privateKey }));
      return (this.vapid = { publicKey, privateKey });
    }
    return (this.vapid = JSON.parse(stored) as VapidKeys);
  }

  /** The public key a browser subscribes with (GET /respond/push). */
  async publicKey(): Promise<string> {
    return (await this.keys()).publicKey;
  }

  /** Stores a browser's subscription under the sign-in `signIn` (its stored key); false, storing nothing, when the body is not one. */
  subscribe(body: unknown, signIn: string): boolean {
    const sub = parseSubscription(body);
    if (!sub) return false;
    this.fleet.db.putPushSubscription({ endpoint: sub.endpoint, sign_in: signIn, p256dh: sub.keys.p256dh, auth: sub.keys.auth, bound: this.bindingOf(sub.endpoint), created_at: this.fleet.now() });
    return true;
  }

  /** Removes the subscription the body's `endpoint` names, held or not; false when it names none. */
  unsubscribe(body: unknown): boolean {
    const endpoint = endpointOf((body as { endpoint?: unknown } | null | undefined)?.endpoint);
    if (endpoint === null) return false;
    this.fleet.db.dropPushSubscription(endpoint);
    return true;
  }

  /** A session's view as the stream broadcast it: a notice when it needs you now and did not, or was not seen, before. */
  saw(view: SessionView): void {
    const now = needsYou(view);
    const before = this.needs.get(view.id) === true;
    this.needs.set(view.id, now);
    if (now && !before) void this.send(view);
  }

  /** A session that left the live set: it notifies again should it come back needing you. */
  forget(id: string): void {
    this.needs.delete(id);
  }

  /**
   * The in-page notice (attention.ts:95-100), to every device of a sign-in used within SIGN_IN_MAX_AGE_MS: the session, its project
   * and machine, and where to open it; no ask text or answer. The same tag replaces a session's earlier notice on the device.
   * Nothing is loaded while no device is subscribed.
   */
  private async send(view: SessionView): Promise<void> {
    try {
      const devices = this.fleet.db.pushSubscriptions(this.fleet.now() - SIGN_IN_MAX_AGE_MS);
      if (devices.length === 0) return;
      const payload = JSON.stringify({ title: 'Needs you', body: `${view.name}\n${noticeWhere(view)}`, tag: `you:${view.id}`, url: `${this.basePath}/phone/#/s/${encodeURIComponent(view.id)}` });
      const { sendNotification } = await import('web-push');
      const { publicKey, privateKey } = await this.keys();
      const options = { ...SEND, vapidDetails: { subject: SUBJECT, publicKey, privateKey } };
      for (const d of devices) {
        sendNotification({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } }, payload, options).catch((err: unknown) => this.failed(d.endpoint, err));
      }
    } catch (err) {
      // A notice must never stop the broadcast that carried it; a failed load of web-push is reported here, at every notice.
      this.logger.warn(`sitrep: notices not sent: ${(err as Error).message}`);
    }
  }

  /**
   * A send that failed. A 404 or 410 means the device's subscription is gone, the only statuses RFC 8030 treats so
   * (collie bridge/push.ts:1014-1018), so it is deleted; any other failure keeps it, with one line naming the push service's host
   * and the status or error code. web-push is loaded by then; `import()` gives Node's cached module.
   */
  private async failed(endpoint: string, err: unknown): Promise<void> {
    const { WebPushError } = await import('web-push');
    if (err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410)) return this.fleet.db.dropPushSubscription(endpoint);
    const code = (err as { code?: unknown } | null)?.code;
    const why = err instanceof WebPushError ? `HTTP ${String(err.statusCode)}` : typeof code === 'string' ? code : 'no error code';
    this.logger.warn(`sitrep: a notice to ${new URL(endpoint).host} failed (${why}); its device stays subscribed`);
  }
}
