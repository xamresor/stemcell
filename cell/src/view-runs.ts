// The runs view: every run of every cell, newest first.
import type { JournalPort, StepEvent } from "@stem-cell/medium";
import { addSpend, priceText, spendFields, type Spend, type TotalSpend } from "./spend.js";

export type RunStatus = "ok" | "needs_human" | "failed";

export interface RunStep extends Spend {
  step: string;
  executor: string;
  ms: number;
  status: NonNullable<StepEvent["status"]>;
  ts: string;
  /** what it took, in words; empty when no model was asked. A page cannot import the engine, so it gets them ready */
  price: string;
  note?: string;
  shadowMatched?: boolean;
  replayed?: boolean;
  /** taken over from an earlier try of the same message */
  resumed?: boolean;
}

export interface RunRow extends TotalSpend {
  runId: string;
  cell: string;
  /** when its first step was written */
  startedAt: string;
  ms: number;
  price: string;
  status: RunStatus;
  steps: RunStep[];
}

export interface RunsView {
  runs: RunRow[];
  totals: { runs: number; ok: number; needsHuman: number; failed: number } & TotalSpend;
  /** what `totals` took, in words */
  price: string;
  /** the cells that have runs in what was read, for the page's filter */
  cells: string[];
  /** page renders and views in what was read — hidden unless `pages`, counted so the page can say so */
  pageRuns: number;
}

export interface RunsQuery {
  cell?: string;
  status?: RunStatus;
  /** runs, not steps */
  limit?: number;
  /**
   * Page renders and page views are runs too (`serve:…`, `view:…` — serve.ts names them so). Every open
   * tab writes one, so on a live machine they bury the work. Hidden unless asked for; `pages` counts them.
   */
  pages?: boolean;
}

/** A run that only drew a page or recorded a page view — serve.ts gives them these prefixes. */
export const isPageRun = (runId: string): boolean => runId.startsWith("serve:") || runId.startsWith("view:");

/** How many journal events one page reads. A run is a handful of steps, so this is a few hundred runs. */
const RUNS_READ_LIMIT = 2000;
const WORST: Record<RunStatus, number> = { ok: 0, needs_human: 1, failed: 2 };
/** Sums of floats end in noise, and a page prints what it gets. */
const cents = (n: number): number => Math.round(n * 1e6) / 1e6;
const add = (a: TotalSpend, b: Spend): TotalSpend => {
  const sum = addSpend(a, b);
  return { ...sum, costUsd: cents(sum.costUsd), ...(sum.countedUsd ? { countedUsd: cents(sum.countedUsd) } : {}) };
};

/**
 * The journal, grouped by run. Read-only, and the one place that adds a run up: a page that summed
 * costs itself would be a second ledger that can disagree with the first (invariant 7).
 *
 * A run's status is its worst step. A SKIPPED step never ran, so it counts as nothing at all — calling a
 * run "failed" because its model step had no work would invent trouble that did not happen.
 */
export function runsView(journal: JournalPort, q: RunsQuery): RunsView {
  const events = journal.read({ ...(q.cell ? { cell: q.cell } : {}), limit: RUNS_READ_LIMIT });
  const byRun = new Map<string, RunRow>();
  for (const e of events) {
    let row = byRun.get(e.runId);
    if (!row) {
      row = { runId: e.runId, cell: e.cell, startedAt: e.ts, ms: 0, costUsd: 0, price: "", status: "ok", steps: [] };
      byRun.set(e.runId, row);
    }
    const status = e.status ?? "ok";
    row.steps.push({
      step: e.step,
      executor: e.executor,
      ms: e.ms,
      status,
      ts: e.ts,
      ...spendFields(e),
      price: priceText(e),
      ...(e.note !== undefined ? { note: e.note } : {}),
      ...(e.shadowMatched !== undefined ? { shadowMatched: e.shadowMatched } : {}),
      ...(e.replayed !== undefined ? { replayed: e.replayed } : {}),
      ...(e.resumed ? { resumed: true } : {}),
    });
    row.ms += e.ms;
    Object.assign(row, add(row, e));
    row.price = priceText(row);
    if (status !== "skipped" && WORST[status] > WORST[row.status]) row.status = status;
    if (e.ts < row.startedAt) row.startedAt = e.ts;
  }
  let runs = [...byRun.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  const pageRuns = runs.filter((r) => isPageRun(r.runId)).length;
  if (!q.pages) runs = runs.filter((r) => !isPageRun(r.runId));
  const cells = [...new Set(runs.map((r) => r.cell))].sort();
  if (q.status) runs = runs.filter((r) => r.status === q.status);
  if (q.limit !== undefined) runs = runs.slice(0, Math.max(0, q.limit));
  const spend = runs.reduce(add, { costUsd: 0 });
  return {
    runs,
    totals: {
      runs: runs.length,
      ok: runs.filter((r) => r.status === "ok").length,
      needsHuman: runs.filter((r) => r.status === "needs_human").length,
      failed: runs.filter((r) => r.status === "failed").length,
      ...spend,
    },
    price: priceText(spend),
    cells,
    pageRuns,
  };
}
