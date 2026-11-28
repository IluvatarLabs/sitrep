// Answering OpenCode sessions from the dashboard, on the server half of answering codex-reporter
// uses, shared, not copied (codex-reporter/src/asks.ts AskChannel). Each pending permission request, and each question form the
// dashboard can show, is announced on its board session while the server takes answers for it, the level covers its kind and the
// session is not done; the owner's answer goes back as OpenCode's own reply and nothing else: a permission's `once`, or
// `reject` with the owner's reason, never `always`; a question form's answer. OpenCode's first reply wins
// (`oc@6f05140 core/src/permission.ts:337-338`, `core/src/form.ts:184`).
import {
  isFormAlreadySettledError,
  isFormNotFoundError,
  isPermissionNotFoundError,
  isSessionNotFoundError,
} from '@opencode/client';
import { acceptsFor, RESPOND_LIMITS as L, type Ask, type AskQuestion, type Delivery, type DeliveryResult, type RespondInfo, type RespondKind, type RespondLevel } from '../../server/src/fleet/protocol.js';
import { block, oneLine, toolInput, type AskChannel } from '../../codex-reporter/src/asks.js';
import { clip } from '../../codex-reporter/src/report.js';
import type { Transport } from '../../codex-reporter/src/transport.js';
import type { Fleet, Form, Perm } from './fleet.js';

/** No answer to a reply within this long is `not-taken`. */
const REPLY_MS = 15_000;

interface OpenAsk {
  readonly ask: Ask;
  kind: 'permission' | 'question';
  rootId: string;
  /** The OpenCode session that asked, and for a permission the model step it came from (`source.messageID`). */
  sessionId: string;
  step: string | undefined;
  /** A question's fields as OpenCode asked them: answers by position become their values. */
  fields: Form['fields'] | [];
  done: boolean;
  announced: boolean;
  listening: boolean;
  /** Denied with another request of its step that the dashboard denied: its own reject closes it `closed`, `denied`. */
  marked: boolean;
}

/** A reply OpenCode answered 404 or 409: the request or its session is gone, or it was settled first. */
const settledFirst = (err: unknown): boolean => isPermissionNotFoundError(err) || isSessionNotFoundError(err) || isFormNotFoundError(err) || isFormAlreadySettledError(err);

/**
 * A question form the dashboard can show: OpenCode's question tool's (`metadata.kind: "question"`), at most 4 fields of at most 4
 * options (`core/src/tool/plugin/question.ts:63-130`): each field a question, its title the header, its description the question,
 * its options as labelled, many when a multiselect, a typed answer when it takes a custom one. Any other form is answered in OpenCode.
 */
function questionAsk(f: Form, agentId: string | null): Ask | null {
  if (f.metadata?.kind !== 'question' || f.fields.length > L.questions) return null;
  const questions: AskQuestion[] = [];
  for (const field of f.fields) {
    if (field.type !== 'string' && field.type !== 'multiselect') return null;
    const options = field.options ?? [];
    if (options.length > L.options) return null;
    questions.push({
      question: block(field.description ?? '', L.question),
      header: oneLine(field.title ?? '', L.header),
      multiSelect: field.type === 'multiselect',
      options: options.map((o) => ({ label: oneLine(o.label, L.label), description: block(o.description ?? '', L.description), preview: null })),
      allowsText: field.custom === true,
    });
  }
  return { id: f.id, kind: 'question', agentId, openedAt: f.at, allowsReply: false, questions };
}

/** The form answer for the dashboard's: each answered field's option value, its values, or the typed text; a skipped one left out. */
function formAnswer(fields: Form['fields'] | [], d: Delivery): Record<string, string | string[]> | null {
  const answer: Record<string, string | string[]> = {};
  fields.forEach((field, i) => {
    const given = d.answers?.[i];
    if (!given || (field.type !== 'string' && field.type !== 'multiselect')) return;
    const many = field.type === 'multiselect';
    if ('text' in given) {
      if (field.custom === true && given.text.trim()) answer[field.key] = many ? [given.text] : given.text;
      return;
    }
    const values = given.options.flatMap((n) => field.options?.[n]?.value ?? []);
    if (values.length) answer[field.key] = many ? values : values[0]!;
  });
  return Object.keys(answer).length ? answer : null;
}

export class Asks {
  /** Report.session.respond: the level's question and permission kinds, the only two OpenCode is answered with. */
  readonly info: RespondInfo;
  private readonly open = new Map<string, OpenAsk>();

  constructor(
    private readonly fleet: Fleet,
    private readonly channel: AskChannel,
    level: RespondLevel,
    activityFeed: boolean,
    private readonly transportOf: (rootId: string) => Transport | undefined,
  ) {
    this.info = { level, accepts: acceptsFor(level, [], activityFeed).filter((k) => k === 'question' || k === 'permission'), limits: [] };
  }

  /** The dashboard may answer now: connected, the last reply said `respond: true`, the level takes the kind, the session not done. */
  private responding(rootId: string, kind: RespondKind): boolean {
    const b = this.fleet.boards.get(rootId);
    return !!b && b.endReason === null && this.fleet.link !== null && !!this.transportOf(rootId)?.respond && this.info.accepts.includes(kind);
  }

  /** The asks open now for a board, sent with its report while the server takes answers. */
  asksFor(rootId: string): Ask[] {
    return [...this.open.values()].filter((a) => !a.done && a.listening && a.rootId === rootId).map((a) => a.ask);
  }

  /**
   * One pass: asks of requests settled in OpenCode since the pass before close (a reply elsewhere, by the rules below); asks of
   * requests no longer pending stop (the connection ended, or the board was forgotten); and every pending request the dashboard
   * may answer now is announced and listened for, once.
   */
  pass(): void {
    for (const [id, how] of this.fleet.settled) {
      if (!how.seen) {
        how.seen = true;
        continue;
      }
      this.fleet.settled.delete(id);
      const a = this.open.get(id);
      this.open.delete(id);
      if (!a || a.done) continue;
      a.done = true;
      if (!a.announced) continue;
      // OpenCode's shutdown rejects what is pending before it unloads (`core/src/location-lifecycle.ts:59-72`,
      // `core/src/permission.ts:161-173`): closed, no answer. A reject that came with the dashboard's own Deny of its step is
      // closed as denied with it; any other reply was given in OpenCode.
      const b = this.fleet.boards.get(a.rootId);
      if (how.answer === null || (b && b.shutdownAt >= how.at)) this.channel.close(a.rootId, a.ask, 'closed');
      else if (a.marked && how.reject) this.channel.close(a.rootId, a.ask, 'closed', 'denied');
      else this.channel.close(a.rootId, a.ask, 'terminal', how.answer);
    }
    for (const [id, a] of this.open) {
      if (this.fleet.perms.has(id) || this.fleet.forms.has(id) || this.fleet.settled.has(id)) continue;
      a.done = true;
      this.open.delete(id);
    }
    for (const r of this.fleet.perms.values()) this.consider(r.id, r.sessionID, 'permission', (agentId) => this.permissionAsk(r, agentId), r.source?.messageID);
    for (const f of this.fleet.forms.values()) this.consider(f.id, f.sessionID, 'question', (agentId) => questionAsk(f, agentId));
  }

  private consider(id: string, sessionId: string, kind: OpenAsk['kind'], build: (agentId: string | null) => Ask | null, step?: string): void {
    const s = this.fleet.sessions.get(sessionId);
    if (!s || !this.responding(s.rootId, kind)) return;
    let a = this.open.get(id);
    if (a?.done || a?.listening) return;
    if (!a) {
      const ask = build(s.parentId === null ? null : s.id);
      if (!ask) return;
      const form = this.fleet.forms.get(id);
      a = { ask, kind, rootId: s.rootId, sessionId, step, fields: form?.fields ?? [], done: false, announced: false, listening: false, marked: false };
      this.open.set(id, a);
    }
    a.listening = true;
    void this.listen(a);
  }

  /**
   * A permission's ask: the call's input with the request's resources, metadata and message, redacted and bounded (toolInput).
   * Allow once only when that input was found and is shown whole (the cut rule, toolInput). A Deny takes a reason, stops
   * OpenCode's turn without one (`core/src/session/runner/step.ts:321-324`), and denies the step's other requests too
   * (`core/src/permission.ts:345-366`).
   */
  private permissionAsk(r: Perm, agentId: string | null): Ask {
    const input = r.source ? this.fleet.sessions.get(r.sessionID)?.calls.get(r.source.id)?.input : undefined;
    const shown = toolInput({ ...input, resources: r.resources, ...(r.metadata ? { metadata: r.metadata } : {}), ...(r.message ? { message: r.message } : {}) });
    return {
      id: r.id,
      kind: 'permission',
      agentId,
      openedAt: r.at,
      allowsReply: false,
      tool: { name: clip(r.action, 120), input: shown.input, cut: shown.cut || !input, denyReason: true, denyStopsTurn: true, denyWholeStep: true },
    };
  }

  private async announce(a: OpenAsk): Promise<number> {
    const status = await this.channel.announce(a.rootId, a.ask);
    if (status === 200) a.announced = true;
    return status;
  }

  private async listen(a: OpenAsk): Promise<void> {
    await this.announce(a);
    // Stopped while still open (the dashboard may no longer answer it): it rides no more reports, and a later pass listens again.
    if (await this.channel.wait(a.rootId, a, () => this.responding(a.rootId, a.kind), (d) => this.take(a, d), () => this.announce(a))) a.listening = false;
  }

  /**
   * An answer this ask takes, while the dashboard may still answer it, sent once as OpenCode's reply. Before a reject, the step's
   * other open asks are marked; a reply that does not take clears them. 204 is `took`; 404 or 409 `closed`; anything else, or
   * nothing within 15 s, `not-taken`.
   */
  private take(a: OpenAsk, d: Delivery): boolean {
    const link = this.fleet.link;
    const fits = a.kind === 'question' ? d.kind === 'question' : d.kind === 'deny' || (d.kind === 'allow-once' && !a.ask.tool?.cut);
    const answer = a.kind === 'question' ? formAnswer(a.fields, d) : null;
    if (!fits || !link || !this.responding(a.rootId, a.kind) || (a.kind === 'question' && !answer)) return false;
    a.done = true;
    if (!this.fleet.perms.has(a.ask.id) && !this.fleet.forms.has(a.ask.id)) {
      this.channel.result(a.rootId, d.id, 'closed');
      return true;
    }
    const signal = AbortSignal.timeout(REPLY_MS);
    let marked: OpenAsk[] = [];
    let reply: Promise<void>;
    if (answer) reply = link.client.session.form.reply({ sessionID: a.sessionId, formID: a.ask.id, answer }, { signal });
    else {
      const reject = d.kind === 'deny';
      const message = reject ? d.text?.trim() : undefined;
      if (reject) marked = [...this.open.values()].filter((o) => o !== a && !o.done && o.kind === 'permission' && o.sessionId === a.sessionId && o.step === a.step);
      for (const o of marked) o.marked = true;
      reply = link.client.permission.reply({ sessionID: a.sessionId, requestID: a.ask.id, decision: reject ? 'reject' : 'once', ...(message ? { message } : {}) }, { signal });
    }
    void reply.then(
      () => this.channel.result(a.rootId, d.id, 'took'),
      (err: unknown) => {
        for (const o of marked) o.marked = false;
        const result: DeliveryResult = settledFirst(err) ? 'closed' : 'not-taken';
        this.channel.result(a.rootId, d.id, result);
      },
    );
    return true;
  }
}
