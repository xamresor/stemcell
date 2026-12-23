// Projections of the journal — the questions the organism answers about itself.
//
// These lived inside the event log in v2, which put the MEANING of a step event in layer 1. Storage
// stores; interpretation belongs here. Nothing below keeps state: every answer is computed from the
// one append-only log, so there is no second store to fall out of sync.
import type { JournalPort, StepEvent } from "@stem-cell/medium";

/**
 * Measured stability of a step over its last `window` runs. 1.0 means the same output hash every
 * time — a crystallization candidate.
 *
 * Returns undefined below `minRuns`, because INSUFFICIENT EVIDENCE IS NOT A VERDICT. That rule is
 * the difference between measuring and guessing, and it is why the word for "we have not looked
 * enough" is `unknown` rather than `no`.
 */
export function measuredStability(journal: JournalPort, cell: string, step: string, window = 10, minRuns = 3): number | undefined {
  // `limit` asks the store for the tail. It is deliberately larger than `window`: replays and failures
  // are filtered out below, and asking for exactly ten would return fewer than ten usable runs.
  const runs = journal
    .read({ cell, step, limit: window * 5 })
    .filter((e) => !e.replayed) // a replay repeats the recording; it must not inflate stability
    .filter((e) => !e.status || e.status === "ok") // failed steps share outputHash "" and would fake it
    .slice(-window);
  if (runs.length < minRuns) return undefined;
  const counts = new Map<string, number>();
  for (const r of runs) counts.set(r.outputHash, (counts.get(r.outputHash) ?? 0) + 1);
  return Math.max(...counts.values()) / runs.length;
}

/** A run that went well, and no repetition of another one. */
export const isFresh = (e: StepEvent): boolean => (e.status ?? "ok") === "ok" && !e.replayed && !e.resumed;

/** The model has answered in this run: alone, beside a code, after one that was not sure, or to check one. */
export const askedModel = (e: StepEvent): boolean => isFresh(e) && (e.executor === "ai" || e.executor === "shadow" || e.unsure === true || e.canary === true);

/** The last answers of the model that a price is taken from. */
const PRICED = 200;

/** What one answer of the model costs, by the last ones that had a price. Undefined: none had. */
export function priceOfAnswer(events: StepEvent[]): number | undefined {
  const paid = events.filter((e) => askedModel(e) && e.costUsd).slice(-PRICED);
  return paid.length ? paid.reduce((sum, e) => sum + e.costUsd!, 0) / paid.length : undefined;
}

/** What the runs of a step say about a code path that answered beside the model. */
export interface ShadowEvidence {
  /** comparisons in the window */
  judged: number;
  /** how many of them agreed */
  matched: number;
  /** runs in which the code path said it was not sure: neither for it nor against it, and the model still answers them */
  unsure?: number;
}

/**
 * Over the last `window` comparisons. A replay repeats a recording, so it is the same evidence twice and not counted, and
 * what another version of learned code did (learned.ts) is no evidence for this one.
 */
export function shadowEvidence(events: StepEvent[], window: number, version = events.at(-1)?.learned ?? 0): ShadowEvidence {
  const real = events.filter((e) => !e.replayed && (e.learned ?? 0) === version);
  const judged = real.filter((e) => e.shadowMatched !== undefined).slice(-window);
  const unsure = real.filter((e) => e.unsure === true).length;
  return { judged: judged.length, matched: judged.filter((e) => e.shadowMatched).length, ...(unsure ? { unsure } : {}) };
}

/** Display convenience: unknown reads as 0. Never use this to decide a promotion. */
export function stability(journal: JournalPort, cell: string, step: string, window = 10, minRuns = 3): number {
  return measuredStability(journal, cell, step, window, minRuns) ?? 0;
}

export interface InboxItem {
  cell: string;
  runId: string;
  /** runId without a trailing :attempt — a later attempt of the same task resolves earlier ones */
  taskKey: string;
  step: string;
  ts: string;
  note?: string;
}

const taskKeyOf = (runId: string): string => runId.replace(/:\d+$/, "");

/**
 * The human inbox: every needs_human run that no LATER run of the same (cell, task) has since
 * closed with ok.
 *
 * Failures are the nurse's business, not a person's — only needs_human is an explicit hand-off,
 * which is the whole point of it being a distinct outcome rather than a kind of error.
 */
export function humanInbox(journal: JournalPort, since?: string): InboxItem[] {
  // Pairing a needs_human run with a LATER ok run of the same task is inherently a scan, so the caller
  // gets to bound it. The projection itself stays complete — a window is a display decision, and putting
  // one in here would quietly redefine what "open" means.
  const events = journal.read(since !== undefined ? { since } : undefined);
  type Agg = { status: "ok" | "failed" | "needs_human" | "skipped"; ts: string; step: string; note?: string };
  const runs = new Map<string, Agg>();
  for (const e of events) {
    const k = `${e.cell} ${e.runId}`;
    const agg = runs.get(k) ?? { status: "ok" as const, ts: e.ts, step: e.step };
    agg.ts = e.ts;
    const st = e.status ?? "ok";
    if (st === "failed") agg.status = "failed";
    else if (st === "needs_human" && agg.status !== "failed") agg.status = "needs_human";
    if (st !== "ok") {
      agg.step = e.step;
      if (e.note) agg.note = e.note;
    }
    runs.set(k, agg);
  }
  const lastOkByTask = new Map<string, string>();
  for (const [k, agg] of runs) {
    if (agg.status !== "ok") continue;
    const [cell, runId] = k.split(" ") as [string, string];
    const tk = `${cell} ${taskKeyOf(runId)}`;
    if ((lastOkByTask.get(tk) ?? "") < agg.ts) lastOkByTask.set(tk, agg.ts);
  }
  const items: InboxItem[] = [];
  for (const [k, agg] of runs) {
    if (agg.status !== "needs_human") continue;
    const [cell, runId] = k.split(" ") as [string, string];
    const okTs = lastOkByTask.get(`${cell} ${taskKeyOf(runId)}`);
    if (okTs && okTs > agg.ts) continue; // a later ok run of the same task closed it
    items.push({ cell, runId, taskKey: taskKeyOf(runId), step: agg.step, ts: agg.ts, ...(agg.note ? { note: agg.note } : {}) });
  }
  return items.sort((a, b) => (a.ts < b.ts ? 1 : -1));
}

/**
 * The step name layer 2 writes when a person opens a cell's page. It is a journal line so that
 * "somebody is looking at this" is a fact every projection can read — but it is not a run, and
 * anything counting runs must skip it.
 */
export const VIEW_STEP = "view";

/** The step name for "this cell waits for money" and "it has money again". A fact about the cell, not a run. */
export const MONEY_STEP = "money";

/** The step name for "other models were tried on this worker's questions". Its line holds what the trial took. */
export const MEASURE_STEP = "measure";

/** Who else writes journal lines, about something that all workers share. None of them is a worker, and no worker may have such a name. */
export const MODEL_SOURCE = "model";
export const CONNECTION_SOURCE = "connection";
export const TELEMETRY = "telemetry";
export const NOT_WORKERS: ReadonlyMap<string, string> = new Map([
  [MODEL_SOURCE, "what the model's provider says"],
  [CONNECTION_SOURCE, "what the connected services say"],
  [TELEMETRY, "whether the runs reach the collector"],
]);

/** The names the engine itself writes under a worker's name. None of them is a step of the worker. */
export const ENGINE_STEPS: ReadonlySet<string> = new Set([VIEW_STEP, MONEY_STEP, MEASURE_STEP, "emit", "claim"]);

/** Of these, the ones that are not a run at all, so they use up nobody's hourly limit. */
const NOT_RUNS: ReadonlySet<string> = new Set([VIEW_STEP, MONEY_STEP, MEASURE_STEP]);

/**
 * How many runs of a cell started within the last hour — the throttle invariant 9 demands.
 *
 * Views are excluded, and finding out why cost one confused half-hour: with a page open, reloading
 * it wrote journal lines under the cell's name, the throttle counted them as runs, and the cell
 * refused its own render route on the FIRST request. Opening a window is not work.
 */
export function runsInLastHour(journal: JournalPort, cell: string, nowMs: number): number {
  const cutoff = new Date(nowMs - 3_600_000).toISOString();
  const seen = new Set<string>();
  // the cutoff goes to the store, not to a filter over everything it has ever held
  for (const e of journal.read({ cell, since: cutoff })) if (!NOT_RUNS.has(e.step)) seen.add(e.runId);
  return seen.size;
}
