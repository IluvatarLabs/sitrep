// History's filter words, its search and its groups, over the sessions that left in a range, which the fleet has
// read already. A word narrows by what the session's own row says; only a tool an agent called or the record holds, a feedback
// tag and the search phrase ask the database, once each, and only among the sessions still in.
import type { AgentUsageRow, FleetDb, SessionRow } from './db.js';
import { addDays, localDay } from './days.js';
import { costByModel, fromJson, nameOf, projectOf, usageCost, usageLess } from './derive.js';
import { TELEMETRY_PROVIDER } from './ingest.js';
import type { Pricing } from './pricing.js';
import { END_WORDS, MAIN_AND_AGENTS, MAIN_LOOP, modelIdName, UNLISTED_AGENTS, type GitInfo, type GroupKey, type HistoryGroup, type HistoryRow, type LoopReport, type MachineInfo, type ModelUsage } from './protocol.js';

/** The filter's words as the browser sends them, each a query parameter: `q` the plain words as one phrase, the rest one field each. */
export const FILTER_WORDS = ['q', 'p', 'h', 'model', 'tool', 'end', 'fb'] as const;
export type HistoryFilter = Partial<Record<(typeof FILTER_WORDS)[number], string>>;

const has = (text: string | null | undefined, word: string): boolean => (text ?? '').toLowerCase().includes(word);

/** About 40 characters either side of where `phrase` is found in `text`, on one line. */
function around(text: string, phrase: string): string {
  const at = Math.max(0, text.toLowerCase().indexOf(phrase));
  const [from, to] = [Math.max(0, at - 40), at + phrase.length + 40];
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ')}${to < text.length ? '…' : ''}`;
}

export interface FilterContext {
  home: string;
  /** Why a session ended, as History words it. */
  endOf(row: SessionRow): string | null;
  /** Whether the reader may search kept text. */
  signedIn: boolean;
}

/**
 * The sessions the filter lets through, in the order given, and for each one the phrase was found in outside its name, project,
 * branch and machine: the text it was found in, or, when it was found in kept text, that text's id (History reads its snippet
 * for the page it shows, `FleetDb.keptHit`). `end:` matches a reason as stored or as its column words it (END_WORDS).
 */
export function filterHistory(db: FleetDb, rows: readonly SessionRow[], f: HistoryFilter, { home, endOf, signedIn }: FilterContext): { rows: SessionRow[]; found: Map<string, string | number> } {
  let kept = rows.filter((r) => (!f.p || has(projectOf(r, home), f.p) || has(r.repo_name, f.p)) && (!f.h || has(r.provider, f.h)) && (!f.model || has(r.model, f.model)) && (!f.end || has(endOf(r), f.end) || has(END_WORDS[endOf(r) ?? ''], f.end)));
  const ids = (): string[] => kept.map((r) => r.id);
  if (f.tool) {
    const tool = f.tool;
    // The main loop's counts are on its row; the database is asked only of the sessions they do not name: of their agents' counts,
    // and, where the report carries no counts at all (Hermes), of the record, which holds every call.
    const countsOf = (r: SessionRow): Record<string, number> | null | undefined => fromJson<LoopReport>(r.loop_json)?.toolCounts;
    const byMainLoop = new Set(kept.filter((r) => Object.keys(countsOf(r) ?? {}).some((name) => name.toLowerCase().startsWith(tool))));
    const rest = kept.filter((r) => !byMainLoop.has(r));
    const byAgentsOrRecord = new Set(db.sessionsWithTool(rest.map((r) => r.id), rest.filter((r) => countsOf(r) == null).map((r) => r.id), tool));
    kept = kept.filter((r) => byMainLoop.has(r) || byAgentsOrRecord.has(r.id));
  }
  if (f.fb) {
    const tag = f.fb;
    const tagged = new Set(db.feedbackOf(ids()).flatMap((x) => (has(x.key, tag) || has(x.value, tag) ? [x.sessionId] : [])));
    kept = kept.filter((r) => tagged.has(r.id));
  }
  const found = new Map<string, string | number>();
  if (f.q) {
    const phrase = f.q;
    // As the Fleet matches a phrase (frontend logic.ts filterSessions).
    const named = (r: SessionRow): boolean => has([nameOf(r), projectOf(r, home), fromJson<GitInfo>(r.git_json)?.branch ?? '', fromJson<MachineInfo>(r.machine_json)?.name ?? ''].join('\n'), phrase);
    const rest = kept.filter((r) => !named(r)).map((r) => r.id);
    for (const hit of db.searchStored(rest, phrase)) if (!found.has(hit.sessionId)) found.set(hit.sessionId, around(hit.text, phrase));
    if (signedIn) for (const hit of db.sessionsWithKept(rest, phrase)) if (!found.has(hit.id)) found.set(hit.id, hit.doc);
    kept = kept.filter((r) => named(r) || found.has(r.id));
  }
  return { rows: kept, found };
}

/** What a group reads of a session: enough to key it and to say what it took. */
export type GroupFacts = Pick<HistoryRow, 'id' | 'provider' | 'model' | 'project' | 'machineName' | 'engineVersion' | 'endedAt' | 'durationSec' | 'costUsd' | 'costPartial' | 'record' | 'feedback'>;

/** The middle of the values (the mean of the middle two); null with none. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The Monday of the week a server-local day is in. */
const weekOf = (day: string): string => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

/** A model's group: its name, "—" with none (a reporter's `unknown` is usage it knows no model for). */
const modelKey = (model: string | null): string => (model === null || model === 'unknown' ? '—' : modelIdName(model));

/** The groups a session is in: one, but a session counts under each of its feedback tags. Unknown is "—". */
function keysOf(r: GroupFacts, by: Exclude<GroupKey, 'agent'>): string[] {
  switch (by) {
    case 'day':
      return [localDay(r.endedAt)];
    case 'week':
      return [weekOf(localDay(r.endedAt))];
    case 'model':
      return [modelKey(r.model)];
    case 'engine':
      return [`${r.provider} ${r.engineVersion ?? '—'}`];
    case 'project':
      return [r.project || '—'];
    case 'machine':
      return [r.machineName ?? '—'];
    case 'feedback':
      return r.feedback.length === 0 ? ['—'] : [...new Set(r.feedback.map((f) => (f.value !== null ? `${f.key}: ${f.value}` : f.score !== null ? `${f.key}: ${String(f.score)}` : f.key)))];
  }
}

/** A cost and the group it adds to; null while unknown. */
export type GroupCost = { key: string } & Pick<HistoryRow, 'costUsd' | 'costPartial'>;

/** What a group holds: a session, or, by agent type, one loop of a session. A figure the harness does not give is null. */
export interface GroupEntry extends GroupCost {
  sessionId: string;
  isAgent: boolean;
  durationSec: number | null;
  turns: number | null;
  toolCalls: number | null;
  knownCalls: number;
  failedCalls: number;
}

/** A session under each key it has. */
export function sessionEntries(r: GroupFacts, by: Exclude<GroupKey, 'agent'>): GroupEntry[] {
  const { id: sessionId, durationSec, costUsd, costPartial, record } = r;
  const counts = { turns: record?.turns ?? null, toolCalls: record?.toolCalls ?? null, knownCalls: record?.knownCalls ?? 0, failedCalls: record?.failedCalls ?? 0 };
  return keysOf(r, by).map((key) => ({ key, sessionId, isAgent: false, durationSec, costUsd, costPartial, ...counts }));
}

/**
 * A session's cost by the model that used it, its agents' included: the session is listed under its main model, but its cost is
 * not all that model's. A main model with no usage of its own adds $0 where the session's usage is known, else unknown.
 */
export function modelCosts(pricing: Pricing | undefined, row: SessionRow): GroupCost[] {
  const main = modelKey(row.model);
  const costs = [...costByModel(pricing, row)].map(([model, costUsd]): GroupCost => ({ key: modelKey(model), costUsd, costPartial: false }));
  return costs.some((c) => c.key === main) ? costs : [...costs, { key: main, costUsd: row.usage_json === null ? null : 0, costPartial: false }];
}

/**
 * A session's loops, each with its own usage alone: its agents, whose reporters send each one's without the agents it started, and
 * its main loop, which used what they leave of the session's. Where an agent's usage is not known, what is left may hold it, so
 * it is the main loop's and agents' together (MAIN_AND_AGENTS). Claude Code names the agent that made a request (from 2.1.310,
 * and never a teammate in its own process), so in a session where it named one, any other agent without a request made none;
 * but one that called a tool did make one, so its usage was missed, and is not known.
 */
export function loopEntries(pricing: Pricing | undefined, row: SessionRow, r: GroupFacts, agents: readonly AgentUsageRow[]): GroupEntry[] {
  const named = row.provider === TELEMETRY_PROVIDER && agents.some((a) => a.usage_json !== null);
  const used = agents.map((a) => {
    const usage = fromJson<ModelUsage[]>(a.usage_json) ?? (named && a.kind !== 'teammate' ? [] : null);
    return usage?.length === 0 && a.tool_calls ? null : usage;
  });
  const whole = fromJson<ModelUsage[]>(row.usage_json);
  const entry = (key: string, usage: ModelUsage[] | null, own: Pick<GroupEntry, 'isAgent' | 'durationSec' | 'turns' | 'toolCalls'>): GroupEntry => {
    const { usd: costUsd, partial: costPartial } = usageCost(pricing, usage);
    // The record counts a session's failed calls, not each loop's.
    return { key, sessionId: row.id, costUsd, costPartial, knownCalls: 0, failedCalls: 0, ...own };
  };
  return [
    entry(used.includes(null) ? MAIN_AND_AGENTS : MAIN_LOOP, whole && usageLess(whole, used.flatMap((u) => u ?? [])), {
      isAgent: false,
      durationSec: r.durationSec,
      turns: r.record?.turns ?? null,
      toolCalls: fromJson<LoopReport>(row.loop_json)?.toolCalls ?? null,
    }),
    ...agents.map((a, i) =>
      entry(a.type === null ? UNLISTED_AGENTS : `${row.provider} ${a.type || '—'}`, used[i]!, {
        isAgent: true,
        durationSec: a.started_at === null || a.ended_at === null ? null : Math.max(0, Math.round((a.ended_at - a.started_at) / 1000)),
        turns: null,
        toolCalls: a.tool_calls,
      }),
    ),
  ];
}

/**
 * History's groups: `entries` by key, each group's total the `costs` under its key, and its share of `allUsd`, what everything
 * listed cost. Days and weeks newest first, any other key by its total, largest first.
 */
export function groupHistory(entries: readonly GroupEntry[], costs: readonly GroupCost[], allUsd: number, by: GroupKey): HistoryGroup[] {
  const groups = new Map<string, { of: GroupEntry[]; costs: GroupCost[] }>();
  const group = (key: string) => {
    if (!groups.has(key)) groups.set(key, { of: [], costs: [] });
    return groups.get(key)!;
  };
  for (const e of entries) group(e.key).of.push(e);
  for (const c of costs) group(c.key).costs.push(c);
  const known = (values: (number | null)[]): number[] => values.filter((v) => v !== null);
  const out = [...groups].map(([key, { of, costs: spent }]): HistoryGroup => {
    // Failed calls are a share of the calls whose outcome is known: with none known, the share is not known either.
    const knownCalls = of.reduce((n, e) => n + e.knownCalls, 0);
    const sum = known(spent.map((c) => c.costUsd)).reduce((n, usd) => n + usd, 0);
    const totalPartial = spent.some((c) => c.costUsd === null || c.costPartial);
    // With something left out and nothing beside it, the total is unknown, never $0.
    const totalUsd = sum === 0 && totalPartial ? null : sum;
    return {
      key,
      sessions: new Set(of.map((e) => e.sessionId)).size,
      agents: of.filter((e) => e.isAgent).length,
      totalUsd,
      totalPartial,
      share: totalUsd === null || allUsd === 0 ? null : totalUsd / allUsd,
      durationSec: median(known(of.map((e) => e.durationSec))),
      costUsd: median(known(of.map((e) => e.costUsd))),
      // Only a known cost is partial (derive.ts usageCost), so these are among the costs the median was taken from.
      costPartial: of.some((e) => e.costPartial),
      turns: median(known(of.map((e) => e.turns))),
      toolCalls: median(known(of.map((e) => e.toolCalls))),
      failedShare: knownCalls === 0 ? null : of.reduce((n, e) => n + e.failedCalls, 0) / knownCalls,
    };
  });
  const byTime = by === 'day' || by === 'week';
  return out.sort((a, b) => (byTime ? 0 : (b.totalUsd ?? -1) - (a.totalUsd ?? -1) || b.sessions - a.sessions) || (a.key < b.key === byTime ? 1 : -1));
}
