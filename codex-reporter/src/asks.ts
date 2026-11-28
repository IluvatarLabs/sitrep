// The server half of answering from the dashboard, shared by every reporter that answers (codex-reporter's Responder,
// opencode-reporter): announce an ask (PUT …/asks/:askId), wait for its answer on the held request (GET …/answer?wait=20), and
// post what became of it — closes and delivery results, queued and sent oldest first — with the Claude reporter's mechanics.
// Moved out of codex-reporter's Responder; what is the harness's own — whether it takes an
// answer now, which answers an ask takes and the native call that sends one, how it re-announces — reaches `wait` as callbacks.
// The ask text rules every reporter builds its asks with (cutMark, fit, block, oneLine, toolInput) are here too.
import { setTimeout as sleep } from 'node:timers/promises';
import { RESPOND_LIMITS, sessionKey, type Ask, type Delivery, type DeliveryResult } from '../../server/src/fleet/protocol.js';
import { redact } from './report.js';
import { isDelivery, retryDelay, serverCall, type HttpResult } from './transport.js';

const L = RESPOND_LIMITS;
const OUTBOX_MAX = 50;
/** The delivery ids kept as acted on (Store.acted). */
export const ACTED_KEPT = 100;

/** An ask's route under its session's. */
const askPath = (ask: Ask) => `/asks/${encodeURIComponent(ask.id)}`;

/** What a cut text ends with, worded as the Claude reporter words it: "[cut off at 40,000 characters]". */
export const cutMark = (max: number) => `[cut off at ${max.toLocaleString('en-US')} characters]`;

/** `text` if it fits in `max` characters, else its first `max` followed by `marker`. */
export const fit = (text: string, max: number, marker = '') => (text.length <= max ? text : text.slice(0, max) + marker);

/** A block of an ask (a question, an option's description): redacted, line breaks kept (CRLF as LF), a cut one marked as cut. */
export const block = (v: unknown, max: number) => fit(redact(String(v ?? '').replace(/\r\n?/g, '\n')), max, `\n\n${cutMark(max)}`);

/** A one-line field of an ask (a header, a label): redacted, whitespace folded to single spaces, cut without a marker. */
export const oneLine = (v: unknown, max: number) => fit(redact(String(v ?? '').replace(/\s+/g, ' ').trim()), max);

/** How deep, and how many array items, a tool's arguments are shown before the rest is left out. */
const INPUT_DEPTH = 6;
const INPUT_ITEMS = 50;

/**
 * A tool's arguments as an ask shows them: every string redacted (a file approval's `patch` line by line, so no rule reaches
 * across a line break and each line of the diff is judged on its own) and held to RESPOND_LIMITS.toolInput, nesting and arrays
 * bounded, the whole held to the same limit as JSON. `cut` says the owner is not seeing the request exactly as made — something
 * was left out or redacted — and an answer may only be to what was shown (the cut rule).
 */
export function toolInput(input: Record<string, unknown>): { input: Record<string, unknown>; cut: boolean } {
  const max = L.toolInput;
  let altered = false;
  const shown = (v: unknown, depth: number, key = ''): unknown => {
    if (typeof v === 'string') {
      const clean = depth === 1 && key === 'patch' ? v.split('\n').map((line) => redact(line)).join('\n') : redact(v);
      altered ||= clean !== v || clean.length > max;
      return fit(clean, max, ` ${cutMark(max)}`);
    }
    if (v === null || typeof v !== 'object') return v;
    if (depth > INPUT_DEPTH) {
      altered = true;
      return '[cut off]';
    }
    if (Array.isArray(v)) {
      altered ||= v.length > INPUT_ITEMS;
      return v.slice(0, INPUT_ITEMS).map((item) => shown(item, depth + 1));
    }
    // fromEntries, not assignment, so a `__proto__` key stays a plain key.
    return Object.fromEntries(Object.entries(v).map(([key, item]) => [key, shown(item, depth + 1, key)]));
  };
  const out = shown(input, 0) as Record<string, unknown>;
  if (JSON.stringify(out).length > max) return { input: { note: 'The input is too long to show here.' }, cut: true };
  return { input: out, cut: altered };
}

/** The deliveries acted on, kept across restarts (saved.ts), and how to save them. */
export interface Store {
  acted: string[];
  save(): void;
}

export class AskChannel {
  private outbox: { sessionId: string; path: string; body: Record<string, unknown> }[] = [];

  constructor(
    private readonly serverUrl: string,
    private readonly token: string,
    private readonly store: Store,
    /** This machine's id; null while it cannot be read (main.ts readThisMachine). */
    private readonly machineId: () => string | null,
  ) {}

  /**
   * One call on `path` under the route of the session `sessionId` names, which takes its id there: that id at this machine's
   * (sessionKey). Null when it could not be made: offline, or this machine's id not yet read, so asks, closes and results wait
   * as the reports do.
   */
  call(method: string, sessionId: string, path: string, body: unknown, timeoutMs: number): Promise<HttpResult | null> {
    const machine = this.machineId();
    if (machine === null) return Promise.resolve(null);
    return serverCall(this.serverUrl, this.token, method, `/api/fleet/sessions/${encodeURIComponent(sessionKey(sessionId, machine))}${path}`, body, timeoutMs);
  }

  /** Announces `ask` on its session: the server's answer, 200 when it took it, 0 when the call could not be made. */
  async announce(sessionId: string, ask: Ask): Promise<number> {
    const res = await this.call('PUT', sessionId, askPath(ask), ask, 15_000);
    return res?.status ?? 0;
  }

  private queueOut(item: { sessionId: string; path: string; body: Record<string, unknown> }): void {
    this.outbox = [...this.outbox, item].slice(-OUTBOX_MAX);
  }

  /** Queues what became of a delivery. */
  result(sessionId: string, deliveryId: string, result: DeliveryResult): void {
    this.queueOut({ sessionId, path: `/deliveries/${encodeURIComponent(deliveryId)}/result`, body: { result, at: Date.now() } });
  }

  /** Queues an ask's close without the dashboard's answer, with what the harness answered when it says (AskClose.answer). */
  close(sessionId: string, ask: Ask, outcome: 'terminal' | 'closed' | 'ended', answer?: string): void {
    this.queueOut({ sessionId, path: `${askPath(ask)}/close`, body: { outcome, at: Date.now(), ...(answer === undefined ? {} : { answer }) } });
  }

  /** Sends the queued closes and results, oldest first. A call that could not be made keeps the rest; any answer drops the item. */
  async flush(): Promise<void> {
    while (this.outbox.length) {
      const item = this.outbox[0]!;
      const res = await this.call('POST', item.sessionId, item.path, item.body, 15_000);
      if (!res) return;
      this.outbox.shift();
    }
  }

  /** Notes a delivery as acted on, kept across restarts, so one handed over twice acts once. */
  acted(id: string): boolean {
    const acted = this.store.acted;
    if (acted.includes(id)) return false;
    acted.push(id);
    while (acted.length > ACTED_KEPT) acted.shift();
    this.store.save();
    return true;
  }

  /** What the held answer request handed over: the delivery a 200 answer carries; null for any other answer or body. */
  deliveryOf(res: HttpResult | null): Delivery | null {
    if (res?.status !== 200) return null;
    let body: unknown;
    try {
      body = JSON.parse(res.text);
    } catch {
      return null;
    }
    const d = (body as { delivery?: unknown } | null)?.delivery;
    return isDelivery(d) ? d : null;
  }

  /**
   * The held-answer loop (the Claude reporter's pollAnswer) for an ask announced on `sessionId`, while it is not finished
   * (`a.done`: answered, resolved or ended, as the harness keeps it) and `open()` says the harness takes an answer to it now.
   * An answer handed over after the ask finished is `closed`; one for this ask goes to `take`, which sends it natively and says
   * whether it took it; any other is `refused`. A 404 (the server no longer holds the ask) re-announces it with `reannounce`.
   * True when it stopped listening while the ask is still open — the harness no longer takes answers to it, or the server
   * answered otherwise — so the ask no longer rides in reports; false once the ask finished or an answer was taken.
   */
  async wait(sessionId: string, a: { readonly ask: Ask; readonly done: boolean }, open: () => boolean, take: (d: Delivery) => boolean, reannounce: () => Promise<number>): Promise<boolean> {
    while (!a.done && open()) {
      const res = await this.call('GET', sessionId, `${askPath(a.ask)}/answer?wait=${L.holdSeconds}`, undefined, (L.holdSeconds + 10) * 1000);
      if (a.done) {
        const d = this.deliveryOf(res);
        if (d && this.acted(d.id)) this.result(sessionId, d.id, 'closed');
        return false;
      }
      if (!res) {
        await sleep(retryDelay(1));
        continue;
      }
      if (res.status === 204) continue;
      if (res.status === 404) {
        if ((await reannounce()) !== 200) await sleep(retryDelay(2));
        continue;
      }
      const d = this.deliveryOf(res);
      if (!d) break;
      if (!this.acted(d.id)) {
        await sleep(1000);
        continue;
      }
      if (d.askId === a.ask.id && take(d)) return false;
      this.result(sessionId, d.id, 'refused');
    }
    return !a.done;
  }
}
