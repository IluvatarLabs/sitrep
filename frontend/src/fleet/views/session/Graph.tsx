// Graph: a session's record drawn as a radial graph.
// Turns sit round a ring, clockwise from the top, numbered as Turns numbers them; each agent is an open circle on the ring
// after the turn it started in. Inside, each tool call is a dot by its turn (an agent's call by the agent), joined to a node for
// its tool and to one for each file it edited. Files come from the session's `edit` events (GET /sessions/:id/edits), each
// joined to the call of its loop that was open when the edit was made (a Claude edit is stamped at its own call's start; a Codex
// one inside the shell call that ran it), else to the turn it fell in. A failed call is red. Model requests are not drawn. The
// rows are the ones Turns reads (useRows), with its note while older ones remain.
// Turns are at even places round the ring; each call is fanned in from its turn or agent at a place set by how many came before
// it there, so it never moves as others arrive; tools and files alone are placed by d3-force, and stay put while the ring keeps
// its turns, as the Fleet's Graph places a new node into its layout (a new turn re-spaces the ring). A drag pans; a pinch, or the
// wheel with Ctrl or ⌘, zooms, spreading the drawing while marks and words keep their size. Pressing a turn or a call opens Turns
// at that row; an agent shows in the inspector.
import { forceCollide, forceManyBody, forceSimulation, forceX, forceY, type SimulationNodeDatum } from "d3-force";
import { select } from "d3-selection";
import { zoom, zoomIdentity, type D3ZoomEvent, type ZoomBehavior, type ZoomTransform } from "d3-zoom";
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { fmtClock, plural } from "../../format";
import type { AgentView, EditsReply, RowView, SessionEdit, SessionView } from "../../types";
import { dotsText } from "../../ui/Dots";
import { textW } from "../graph/model";
import { failure, getJson } from "../settings/api";
import { clock, useWidth } from "./bits";
import { agentName } from "./trace";
import { END_WORD, turnsOf, useRows, type Turn } from "./Turns";

type Kind = "turn" | "agent" | "call" | "tool" | "file";

interface GNode {
  id: string;
  kind: Kind;
  title: string;
  /** A turn's number, a tool's name, a file's base name; null where nothing is written beside the mark. */
  label: string | null;
  /** A turn's or an agent's place round the ring. */
  slot: number;
  /** The row a press opens in Turns: a turn's own row, a call's. */
  row?: string;
  /** An agent's id, for the inspector. */
  agent?: string;
  failed?: boolean;
  running?: boolean;
  /** A tool's calls, or a file's edits. */
  n: number;
}

/** A turn or agent joined to its call (`near`), or a call or turn joined to a tool or a file it edited. */
interface Link {
  a: string;
  b: string;
  near: boolean;
}

interface Model {
  nodes: GNode[];
  links: Link[];
  /** Places round the ring, one a turn loaded. */
  slots: number;
  /** What the layout depends on: the nodes and links drawn, never a state or a title. */
  key: string;
  /** Rows the reporter dropped, from the gap rows loaded. */
  gaps: number;
}

const NO_RECORD = { turns: 0, requests: 0, toolCalls: 0, failedCalls: 0, seq: 0 };

/** When a turn began: its own row's start, or for the rows before the first turn row loaded, the first of them. */
const startOf = (t: Turn): number => (t.head ?? t.rows[0]!).t0;

/** The file's base name across POSIX and Windows separators. */
const baseName = (filePath: string): string => filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1) || filePath;

/**
 * The nodes and links: the turns in time order, numbered from the newest down as Turns numbers them (`numbered` the newest's
 * number); an agent on the first turn it has a row in, as Turns puts its line; and the files of the `edit` events from the first
 * row loaded on.
 */
function modelOf(turns: readonly Turn[], numbered: number, agents: readonly AgentView[], edits: readonly SessionEdit[], running: boolean): Model {
  const nodes: GNode[] = [];
  const byId = new Map<string, GNode>();
  const links = new Map<string, Link>();
  const add = (n: GNode): GNode => {
    byId.set(n.id, n);
    nodes.push(n);
    return n;
  };
  const join = (a: string, b: string, near: boolean) => links.set(`${a}\u0001${b}`, { a, b, near });
  const names = new Map(agents.map((a) => [a.id, agentName(a)]));
  const failedOf = new Map<string, number>();
  // Each loop's calls in time order (main loop ""), for the call open when an edit was made.
  const callsOf = new Map<string, RowView[]>();
  let number = numbered - turns.filter((t) => t.head).length;
  let gaps = 0;
  turns.forEach((turn, slot) => {
    const { head } = turn;
    if (head) number += 1;
    const calls = turn.rows.filter((r) => r.kind === "tool");
    const failed = calls.filter((r) => r.outcome === "failed").length;
    // As Turns reads it: a turn row with no end is no proof it runs, so only the newest, while the session runs.
    const live = running && slot === turns.length - 1 && head !== null && head.t1 === null && !head.end;
    const t = add({
      id: `t:${turn.key}`,
      kind: "turn",
      slot,
      label: head ? String(number) : "…",
      row: head?.id,
      running: live,
      n: calls.length,
      title: dotsText([head ? `Turn ${number}` : "Rows before the first turn loaded", clock(startOf(turn)), live ? "running" : head?.end ? END_WORD[head.end] : null, plural(calls.length, "tool call"), failed ? `${failed} failed` : null]),
    });
    for (const r of turn.rows) {
      if (r.kind === "gap") gaps += r.count ?? 0;
      let owner = t;
      if (r.agentId !== null && r.kind !== "gap") {
        const id = `a:${r.agentId}`;
        owner = byId.get(id) ?? add({ id, kind: "agent", slot, agent: r.agentId, label: null, n: 0, title: `${names.get(r.agentId) ?? r.agentId} (agent)` });
      }
      if (r.kind !== "tool") continue;
      const tool = r.tool ?? "—";
      const c = add({ id: `c:${r.id}`, kind: "call", slot, row: r.id, failed: r.outcome === "failed", label: null, n: 1, title: dotsText([tool, r.outcome ?? "how it ended is not reported", fmtClock(r.t0)]) });
      const mine = callsOf.get(r.agentId ?? "");
      if (mine) mine.push(r);
      else callsOf.set(r.agentId ?? "", [r]);
      join(owner.id, c.id, true);
      const k = byId.get(`k:${tool}`) ?? add({ id: `k:${tool}`, kind: "tool", slot, label: tool, n: 0, title: "" });
      k.n += 1;
      if (c.failed) failedOf.set(k.id, (failedOf.get(k.id) ?? 0) + 1);
      k.title = dotsText([tool, plural(k.n, "call"), failedOf.has(k.id) ? `${failedOf.get(k.id)} failed` : null]);
      join(c.id, k.id, false);
    }
  });
  const starts = turns.map(startOf);
  for (const { agentId, t: at0, path } of edits) {
    if (starts.length === 0 || at0 < starts[0]!) continue;
    // The latest call of its loop that started by then and had not ended.
    const calls = callsOf.get(agentId ?? "") ?? [];
    let [lo, hi] = [0, calls.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (calls[mid]!.t0 <= at0) lo = mid + 1;
      else hi = mid;
    }
    // The latest call of its loop whose span covers the edit (exact start match for calls without a recorded end).
    let at: string | undefined;
    for (let j = lo - 1; j >= 0 && at === undefined; j -= 1) {
      const call = calls[j]!;
      if (call.t0 === at0 || (call.t1 !== null && call.t1 >= at0)) at = `c:${call.id}`;
    }
    if (at === undefined) {
      let i = starts.length - 1;
      while (i > 0 && starts[i]! > at0) i -= 1;
      at = `t:${turns[i]!.key}`;
    }
    const id = `f:${path}`;
    const f = byId.get(id) ?? add({ id, kind: "file", slot: 0, label: baseName(path), n: 0, title: "" });
    f.n += 1;
    f.title = dotsText([path, plural(f.n, "edit")]);
    join(at, id, false);
  }
  const list = [...links.values()];
  return { nodes, links: list, slots: turns.length, key: JSON.stringify([nodes.map((n) => n.id), [...links.keys()]]), gaps };
}

interface Edits {
  list: SessionEdit[];
  more: boolean;
  failed: string | null;
}

/**
 * The session's edits from `since` (the first row loaded) on, read again whenever its record moves: an edit arrives in the same
 * report as its call's row, or an earlier one. The last list read stays drawn while the next is read, and when a read fails.
 */
function useEdits(sessionId: string, since: number | null, seq: number): Edits {
  const [got, setGot] = useState<Edits>({ list: [], more: false, failed: null });
  useEffect(() => {
    if (since === null) return undefined;
    let current = true;
    getJson<EditsReply>(`/sessions/${encodeURIComponent(sessionId)}/edits?since=${since}`).then(
      (r) => current && setGot({ list: r.edits, more: r.more, failed: null }),
      (err: unknown) => current && setGot((was) => ({ ...was, failed: failure(err) })),
    );
    return () => {
      current = false;
    };
  }, [sessionId, since, seq]);
  return got;
}

// ---- layout --------------------------------------------------------------------------------------------------------------

/** The ring's radius in the layout's own units; the drawing scales the layout to the pane. */
const R = 400;

/** A tool's mark grows with its calls (px, and the room it keeps in the layout). */
const toolR = (n: number): number => Math.min(16, 5 + 1.5 * Math.sqrt(n));
/** A tool's or a file's mark: its radius, or half the side of a file's square (px). */
const hubR = (n: GNode): number => (n.kind === "tool" ? toolR(n.n) : 3.5);

interface Pt {
  x: number;
  y: number;
}

/** Where each node is, and for how many turns round the ring. */
interface Layout {
  slots: number;
  at: Map<string, Pt>;
}

/** A tool or a file, the place it is drawn toward, and the room it keeps round it. */
type Hub = SimulationNodeDatum & { id: string; tx: number; ty: number; room: number };

/** A place's angle round the ring, clockwise from the top: `slot`, then `k` of `of` parts of the way to the next. */
const angleOf = (slot: number, slots: number, k = 0, of = 1): number => -Math.PI / 2 + (2 * Math.PI * (slot + k / of)) / Math.max(1, slots);

/** A turn's or an agent's calls fan inward from it, over the 150° that face the centre. */
const FAN = (150 / 180) * Math.PI;
/** The golden ratio's fraction: the k-th call at frac(k·φ) across the fan and √k out spreads them evenly at any count (Vogel's sunflower). */
const PHI = (Math.sqrt(5) - 1) / 2;

/** The k-th call of the turn or agent at `o`, whose angle round the ring is `a`. */
function callPlace(o: Pt, a: number, k: number): Pt {
  const r = 10 + 4.5 * Math.sqrt(2.4 * k);
  const dir = a + Math.PI / 2 + (Math.PI - FAN) / 2 + ((k * PHI) % 1) * FAN;
  return { x: o.x + r * Math.cos(dir), y: o.y + r * Math.sin(dir) };
}

/**
 * Where each node goes. Turns sit at even places round the ring, and a turn's agents evenly between it and the next. Calls fan
 * inward from their turn or agent, each at a place set by how many came before it there, so a call never moves as others
 * arrive. Tools and files alone are laid out by d3-force (300 ticks, from alpha 0.3 when most keep their last place, as the
 * Fleet's Graph runs it): each is drawn toward the mean place of what it is joined to, 60 % of the way out from the centre, and
 * kept apart from the others. One already placed stays put while the ring has as many turns as it had then, else starts there.
 */
function layoutOf(m: Model, was: Layout | null): Layout {
  const at = new Map<string, Pt>();
  const angle = new Map<string, number>();
  const agentsOf = new Map<number, string[]>();
  for (const n of m.nodes) if (n.kind === "agent") agentsOf.set(n.slot, [...(agentsOf.get(n.slot) ?? []), n.id]);
  for (const n of m.nodes) {
    if (n.kind !== "turn" && n.kind !== "agent") continue;
    const peers = agentsOf.get(n.slot) ?? [];
    const a = n.kind === "turn" ? angleOf(n.slot, m.slots) : angleOf(n.slot, m.slots, peers.indexOf(n.id) + 1, peers.length + 1);
    angle.set(n.id, a);
    at.set(n.id, { x: R * Math.cos(a), y: R * Math.sin(a) });
  }
  // A near link joins a turn or agent (a) to its call (b), in time order.
  const count = new Map<string, number>();
  for (const l of m.links.filter((x) => x.near)) {
    const k = count.get(l.a) ?? 0;
    count.set(l.a, k + 1);
    at.set(l.b, callPlace(at.get(l.a)!, angle.get(l.a)!, k));
  }
  // Every other link joins a call or a turn (a) to a tool or file (b).
  const sum = new Map<string, Pt & { n: number }>();
  for (const l of m.links.filter((x) => !x.near)) {
    const [p, s] = [at.get(l.a)!, sum.get(l.b) ?? { x: 0, y: 0, n: 0 }];
    sum.set(l.b, { x: s.x + p.x, y: s.y + p.y, n: s.n + 1 });
  }
  const hold = was !== null && was.slots === m.slots;
  let kept = 0;
  const hubs = m.nodes
    .filter((n) => n.kind === "tool" || n.kind === "file")
    .map((n): Hub => {
      const s = sum.get(n.id) ?? { x: 0, y: 0, n: 1 };
      const h: Hub = { id: n.id, tx: (0.6 * s.x) / s.n, ty: (0.6 * s.y) / s.n, room: n.kind === "tool" ? toolR(n.n) + 8 : 12 };
      const p = was?.at.get(n.id);
      if (p && hold) [h.fx, h.fy] = [p.x, p.y];
      else if (p) [h.x, h.y, kept] = [p.x, p.y, kept + 1];
      else [h.x, h.y] = [h.tx, h.ty];
      return h;
    });
  forceSimulation(hubs)
    .force("x", forceX<Hub>((h) => h.tx).strength(0.1))
    .force("y", forceY<Hub>((h) => h.ty).strength(0.1))
    .force("charge", forceManyBody<Hub>().strength(-40).distanceMax(150))
    .force("apart", forceCollide<Hub>((h) => h.room))
    .stop()
    .alpha(kept > hubs.length / 2 ? 0.3 : 1)
    .tick(300);
  // Nothing crosses the ring: a tool or file the forces left outside it is drawn just inside.
  const inside = R - 20;
  for (const h of hubs) {
    const [x, y] = [h.x ?? 0, h.y ?? 0];
    const d = Math.hypot(x, y);
    at.set(h.id, d <= inside ? { x, y } : { x: (x * inside) / d, y: (y * inside) / d });
  }
  return { slots: m.slots, at };
}

// ---- drawing -------------------------------------------------------------------------------------------------------------

/** The drawing is square, at most this wide (px), with this much room outside the ring for its numbers. */
const MAX_SIDE = 820;
const EDGE = 40;
/** Ring length (px) each turn number needs; with less, every second number is left out, then every third, and so on. */
const NUMBER_ROOM = 28;
const STEP_K = 1.25;
const MAX_K = 16;
const MOVE_HINT = "Drag to move; pinch, or scroll with Ctrl or ⌘, to zoom. Press a turn or a call to open it in Turns.";

const LEGEND: { kind: Kind | "failed"; words: string; mark: ReactNode }[] = [
  { kind: "turn", words: "Turn", mark: <circle className="sg-turn" r={5} /> },
  { kind: "agent", words: "Agent", mark: <circle className="sg-agent" r={5} /> },
  { kind: "call", words: "Tool call", mark: <circle className="sg-call" r={3} /> },
  { kind: "failed", words: "Failed call", mark: <circle className="sg-call is-failed" r={3} /> },
  { kind: "tool", words: "Tool", mark: <circle className="sg-hub" r={6} /> },
  { kind: "file", words: "File edited", mark: <rect className="sg-file" x={-3.5} y={-3.5} width={7} height={7} /> },
];

interface GraphProps {
  /** A session with a record (SessionView.record not null). */
  s: SessionView;
  /** Its main loop runs now, as Turns is told. */
  runs: boolean;
  /** A turn or a call was pressed: open Turns at its row. */
  onRow: (rowId: string) => void;
  onAgent: (agentId: string) => void;
  /** What leads the toolbar row: the page's view switch. */
  lead: ReactNode;
}

export function Graph({ s, runs, onRow, onAgent, lead }: GraphProps) {
  const record = s.record ?? NO_RECORD;
  const rows = useRows(s.id, record.seq);
  const orphans = useRef(new Set<string>()).current;
  const turns = useMemo(() => turnsOf(rows.list, orphans), [rows.list, orphans]);
  const numbered = Math.max(record.turns, turns.filter((t) => t.head).length);
  const edits = useEdits(s.id, rows.list[0]?.t0 ?? null, record.seq);
  const model = useMemo(() => modelOf(turns, numbered, s.agents, edits.list, runs), [turns, numbered, s.agents, edits.list, runs]);
  const last = useRef<Layout | null>(null);
  // Laid out again only when what is drawn changes (model.key), from the last layout's places.
  const { at } = useMemo(() => (last.current = layoutOf(model, last.current)), [model.key]);

  const [boxRef, width] = useWidth<HTMLDivElement>();
  const svgRef = useRef<SVGSVGElement>(null);
  const zoomRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const [view, setView] = useState<ZoomTransform>(zoomIdentity);
  const drawn = model.slots > 0 && width > 2 * EDGE;
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return undefined;
    // The Fleet's Graph's rules: the wheel zooms only with Ctrl or ⌘ (a pinch arrives so), so the page still scrolls under it.
    const behavior = zoom<SVGSVGElement, unknown>()
      .scaleExtent([1, MAX_K])
      .clickDistance(4)
      .filter((e: Event) => (e instanceof WheelEvent ? e.ctrlKey || e.metaKey : !(e as MouseEvent).ctrlKey && !(e as MouseEvent).button))
      .on("zoom", (e: D3ZoomEvent<SVGSVGElement, unknown>) => setView(e.transform));
    const sel = select(el).call(behavior);
    zoomRef.current = behavior;
    setView(zoomIdentity);
    return () => {
      sel.on(".zoom", null);
      zoomRef.current = null;
    };
  }, [drawn]);
  const zoomBy = (f: number) => svgRef.current && zoomRef.current?.scaleBy(select(svgRef.current), f);
  const fit = () => svgRef.current && zoomRef.current?.transform(select(svgRef.current), zoomIdentity);
  const onClick = (e: ReactMouseEvent<SVGSVGElement>) => {
    const el = e.target instanceof Element ? e.target.closest("[data-row], [data-agent]") : null;
    const row = el?.getAttribute("data-row");
    const agent = el?.getAttribute("data-agent");
    if (row) onRow(row);
    else if (agent) onAgent(agent);
  };

  const side = Math.min(width, MAX_SIDE);
  const k = ((side / 2 - EDGE) / R) * view.k;
  const [cx, cy] = view.apply([side / 2, side / 2]);
  const px = (id: string): Pt | null => {
    const p = at.get(id);
    return p ? { x: cx + p.x * k, y: cy + p.y * k } : null;
  };
  const ring = R * k;
  const every = Math.max(1, Math.ceil(model.slots / Math.max(1, Math.floor((2 * Math.PI * ring) / NUMBER_ROOM))));
  let lines = "";
  for (const l of model.links) {
    const [a, b] = [px(l.a), px(l.b)];
    if (a && b) lines += `M${a.x.toFixed(1)} ${a.y.toFixed(1)}L${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
  }
  // Words beside tools and files: the tools, then the files, the busiest first, each on the right of its mark or else the left,
  // and left out where both would cover words already written or another mark (a tool's words yield only to tools' marks), in
  // the greedy order a map places its labels; zooming in spreads the marks and brings more back. A mark without its words still
  // names itself on hover.
  const named = new Map<string, "start" | "end">();
  {
    type Box = [number, number, number, number];
    const hit = (a: Box, b: Box) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
    const hubs = model.nodes.filter((n) => n.kind === "tool" || n.kind === "file").sort((a, b) => (a.kind === b.kind ? b.n - a.n : a.kind === "tool" ? -1 : 1));
    const marks = new Map<string, Box>();
    for (const n of hubs) {
      const p = px(n.id);
      if (p) marks.set(n.id, [p.x - hubR(n), p.y - hubR(n), p.x + hubR(n), p.y + hubR(n)]);
    }
    const markList = [...marks];
    const words: Box[] = [];
    for (const n of hubs) {
      const p = px(n.id);
      if (!p || !n.label) continue;
      const w = textW(n.label, 13, n.kind === "tool");
      const free = (box: Box) => !words.some((b) => hit(b, box)) && !markList.some(([id, m]) => id !== n.id && (n.kind === "file" || id.startsWith("k:")) && hit(m, box));
      const right: Box = [p.x + hubR(n) + 4, p.y - 9, p.x + hubR(n) + 4 + w, p.y + 9];
      const left: Box = [p.x - hubR(n) - 4 - w, p.y - 9, p.x - hubR(n) - 4, p.y + 9];
      const labelSide = free(right) ? "start" : free(left) ? "end" : null;
      if (labelSide === null) continue;
      words.push(labelSide === "start" ? right : left);
      named.set(n.id, labelSide);
    }
  }
  const mark = (n: GNode): ReactNode => {
    const p = px(n.id);
    if (!p) return null;
    const title = <title>{n.title}</title>;
    if (n.kind === "call")
      return (
        <circle key={n.id} className={n.failed ? "sg-call is-failed" : "sg-call"} cx={p.x} cy={p.y} r={3} data-row={n.row}>
          {title}
        </circle>
      );
    if (n.kind === "tool" || n.kind === "file") {
      const r = hubR(n);
      return (
        <g key={n.id}>
          {title}
          {n.kind === "tool" ? <circle className="sg-hub" cx={p.x} cy={p.y} r={r} /> : <rect className="sg-file" x={p.x - r} y={p.y - r} width={2 * r} height={2 * r} />}
          {named.has(n.id) ? (
            <text className={n.kind === "tool" ? "sg-tool" : undefined} x={named.get(n.id) === "start" ? p.x + r + 4 : p.x - r - 4} y={p.y} dy="0.32em" textAnchor={named.get(n.id)}>
              {n.label}
            </text>
          ) : null}
        </g>
      );
    }
    if (n.kind === "agent")
      return (
        <circle key={n.id} className="sg-agent" cx={p.x} cy={p.y} r={6} data-agent={n.agent}>
          {title}
        </circle>
      );
    const a = angleOf(n.slot, model.slots);
    return (
      <g key={n.id}>
        <circle className={n.running ? "sg-turn is-running" : "sg-turn"} cx={p.x} cy={p.y} r={5} data-row={n.row}>
          {title}
        </circle>
        {(model.slots - 1 - n.slot) % every === 0 ? (
          <text className="sg-num" x={cx + (ring + 16) * Math.cos(a)} y={cy + (ring + 16) * Math.sin(a)} dy="0.32em" textAnchor="middle" aria-hidden="true">
            {n.label}
          </text>
        ) : null}
      </g>
    );
  };
  const order: Kind[] = ["call", "file", "tool", "turn", "agent"];
  const has = new Set<Kind | "failed">(model.nodes.map((n) => (n.failed ? "failed" : n.kind)));

  // What the drawing leaves out, said: rows the reporter dropped, edits not read, older rows not loaded (below).
  const notes: string[] = [];
  if (model.gaps > 0) notes.push(`${plural(model.gaps, "row was", "rows were")} not received.`);
  if (edits.failed) notes.push(`Could not read the files edited: ${edits.failed}`);
  if (edits.more && edits.list.length > 0) notes.push(`Files edited before ${clock(edits.list[0]!.t)} are not drawn.`);

  return (
    <div className="sg" ref={boxRef}>
      <div className="sv-bar">
        {lead}
        {drawn ? (
          <div className="sg-zoom" role="group" aria-label="Zoom">
            <button type="button" className="ui-button" aria-label="Zoom out" onClick={() => zoomBy(1 / STEP_K)} disabled={view.k <= 1 + 1e-6}>
              −
            </button>
            <button type="button" className="ui-button" aria-label="Zoom in" onClick={() => zoomBy(STEP_K)} disabled={view.k >= MAX_K - 1e-6}>
              +
            </button>
            <button type="button" className="ui-button" onClick={fit}>
              Fit
            </button>
          </div>
        ) : null}
      </div>
      {rows.failed ? <p className="ui-empty">{`Could not load the record: ${rows.failed}`}</p> : null}
      {!rows.loaded && !rows.failed ? <p className="ui-empty">Loading…</p> : null}
      {rows.loaded && turns.length === 0 ? <p className="ui-empty">Nothing recorded</p> : null}
      {drawn ? (
        <>
          <ul className="sv-legend" aria-label="Marks on the drawing">
            {LEGEND.filter((e) => has.has(e.kind)).map((e) => (
              <li key={e.kind}>
                <svg viewBox="-8 -8 16 16" width="16" height="16" aria-hidden="true">
                  {e.mark}
                </svg>
                {e.words}
              </li>
            ))}
          </ul>
          {rows.more || notes.length > 0 ? (
            <p className="tn-gap">
              {notes.join(" ")}
              {rows.more ? (
                <>
                  {notes.length > 0 ? " " : null}
                  {"Earlier rows are not loaded "}
                  <button type="button" className="sv-link" disabled={rows.paging} onClick={rows.earlier}>
                    Load earlier
                  </button>
                </>
              ) : null}
            </p>
          ) : null}
          <svg
            ref={svgRef}
            className="sg-svg"
            width={side}
            height={side}
            role="img"
            aria-label={`Graph of ${plural(turns.filter((t) => t.head).length, "turn")} and ${plural(model.nodes.filter((n) => n.kind === "call").length, "tool call")}; Turns lists them`}
            onClick={onClick}
          >
            <title>{MOVE_HINT}</title>
            <circle className="sg-ring" cx={cx} cy={cy} r={ring} />
            <path className="sg-link" d={lines} />
            {order.flatMap((kind) => model.nodes.filter((n) => n.kind === kind).map(mark))}
          </svg>
        </>
      ) : null}
    </div>
  );
}
