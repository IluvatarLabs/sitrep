// OpenCode's background service, spoken to only through OpenCode's own client, `@opencode/client` 2.4.2, the package OpenCode's
// terminal and desktop apps use. Its `./service` entry discovers the service
// and never starts one (`Service.discover`, `dist/promise/service.js` `discover`: the registration file, then `GET /api/info`
// with the registration's password); its promise client carries every call the reporter makes, the event stream included. The
// connection rules are those of OpenCode's own `connect` (`node_modules/@opencode/client/dist/chunks/contract-ydhz1zrh.js:40-105`,
// from `client/src/solid/connection.ts`), which the promise client does not carry. Nothing here calls `Service.ensure` or
// `Service.stop`, writes anything of OpenCode's, or runs `opencode`. The password lives only in the client's headers, in memory.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from '@opencode/client';
import { fallback, Service } from '@opencode/client/service';

/** The connection rules of OpenCode's own client (contract-ydhz1zrh.js:4-7): 2 s to connect, 1 s before reconnecting, 45 s idle. */
const CONNECT_MS = 2000;
const RECONNECT_MS = 1000;
const IDLE_MS = 45_000;

/** The event types the reporter follows; `server.connected` always comes, so the client takes no name for it. */
const FOLLOWED = [
  'session.created', 'session.renamed', 'session.archived', 'session.unarchived', 'session.deleted',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.step.started', 'session.step.ended', 'session.step.failed', 'session.text.ended', 'session.tool.input.started',
  'session.tool.called', 'session.tool.success', 'session.tool.failed',
  'session.compaction.started', 'session.compaction.ended', 'session.compaction.failed', 'session.inbox.enqueued', 'session.usage.updated',
  'permission.asked', 'permission.replied', 'form.created', 'form.replied', 'form.cancelled', 'location.shutdown',
] as const;
type Followed = (typeof FOLLOWED)[number];

/** One event the reporter receives: a followed type, or `server.connected`. */
export type Event = Extract<OpenCodeEvent, { type: Followed | 'server.connected' }>;

/** The service as discovered: its client (its password in the client's headers), its URL, and `/api/info`'s version and process. */
export interface Link {
  client: OpenCodeClient;
  url: string;
  version: string;
  pid: number;
  /** Aborted when this connection ends, so no read of it outlives it. */
  signal: AbortSignal;
}

export interface Listener {
  /** Each `server.connected` (the first event of a stream, as OpenCode's client requires it). */
  up(link: Link): void;
  event(e: Event): void;
  /** The stream ended or no service was found, and why; another try follows a second later. */
  down(why: string): void;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Follows OpenCode's service for as long as the process runs: discover, connect, follow, and when the stream ends reconnect a
 * second later, discovering again first, every time (connection.ts runStream, contract-ydhz1zrh.js:106-144). `stateHome` is
 * `XDG_STATE_HOME` where the env file sets it: the registration file is then `<it>/opencode/service.json`, the option
 * `Service.discover` takes as an absolute path (`dist/service.d.ts:15-21`); otherwise the client's own default.
 */
export async function follow(stateHome: string, listener: Listener): Promise<never> {
  const file = stateHome ? path.join(stateHome, 'opencode', 'service.json') : undefined;
  for (;;) {
    // Its reads end only after `down`, so the listener sees them end as the connection's, not as failed reads.
    const conn = new AbortController();
    listener.down(await connect(file, FOLLOWED, listener, conn.signal));
    conn.abort();
    await sleep(RECONNECT_MS);
  }
}

/** One connection, from discovery to the stream's end; resolves with why it ended. */
async function connect(file: string | undefined, types: readonly Followed[], listener: Listener, ended: AbortSignal): Promise<string> {
  let endpoint;
  try {
    endpoint = await Service.discover(file ? { file } : {});
  } catch (err) {
    return message(err);
  }
  // `discover` says nothing of why: a registration file not there, or one whose service did not answer as OpenCode 2's (stale,
  // starting, or OpenCode 1). Only the file's presence is checked here, a stat.
  const registration = file ?? fallback();
  if (!endpoint) return fs.existsSync(registration) ? `the service ${registration} names did not answer` : `no ${registration}`;
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
  let link: Link;
  try {
    const info = await client.server.info({ signal: AbortSignal.timeout(CONNECT_MS) });
    link = { client, url: endpoint.url, version: info.version, pid: info.pid, signal: ended };
  } catch (err) {
    return `${endpoint.url} did not answer (${message(err)})`;
  }
  // OpenCode's connect: the first event within 2 s and it must be `server.connected`; afterwards any byte (keepalives every 15 s,
  // server/src/handlers/event.ts:23) re-arms a 45 s watchdog, which drops a stalled stream.
  const request = new AbortController();
  const timeout = setTimeout(() => request.abort(new Error('no first event within 2 s')), CONNECT_MS);
  let watchdog: NodeJS.Timeout | undefined;
  let connected = false;
  const touch = () => {
    if (!connected) return;
    clearTimeout(watchdog);
    watchdog = setTimeout(() => request.abort(new Error('the event stream stalled')), IDLE_MS);
  };
  try {
    const events = client.event.subscribe({ types, signal: request.signal, onActivity: touch })[Symbol.asyncIterator]();
    for (let next = await events.next(); !next.done; next = await events.next()) {
      if (!connected && next.value.type !== 'server.connected') return 'the event stream did not start with server.connected';
      if (!connected) clearTimeout(timeout);
      connected = true;
      touch();
      if (next.value.type === 'server.connected') listener.up(link);
      else listener.event(next.value);
    }
    return request.signal.reason instanceof Error ? request.signal.reason.message : 'the event stream ended';
  } catch (err) {
    return message(err);
  } finally {
    request.abort();
    clearTimeout(timeout);
    clearTimeout(watchdog);
  }
}
