// Time, as a projection of the journal — the twin of `verdicts.ts`, which does the same for money.
//
// Every step event already carries `ms` (medium/src/ports.ts), so nothing here is instrumented: it is
// read. That distinction matters, because a timing report built from its own stopwatch measures the
// report, while this one measures what actually ran.
//
// What it answers, and nothing more: where the seconds go. Which step is slow, whether it is slow because
// the network is slow or because a model is thinking, and whether the worst case is far from the median —
// an average alone hides the one run in twenty that takes a minute.
import type { JournalPort, StepEvent } from "@stem-cell/medium";
import { addSpend, priceText, type TotalSpend } from "./spend.js";

export interface StepTiming {
  cell: string;
  step: string;
  executor: string;
  runs: number;
  medianMs: number;
  p90Ms: number;
  worstMs: number;
  totalMs: number;
  /** what this step has cost in total, so slow and expensive can be told apart */
  totalUsd: number;
  /** the same in words, with what is unknown and what a subscription paid */
  price: string;
  failures: number;
  /** steps that never ran because their declared precondition did not hold — a fact, not a fault */
  skipped: number;
}

export interface RunTiming {
  runId: string;
  cell: string;
  steps: number;
  totalMs: number;
  startedAt: string;
}

const pick = (sorted: number[], q: number): number =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))]!;

export function stepTimings(journal: JournalPort, filter?: { cell?: string; since?: string; limit?: number }): StepTiming[] {
  // a step taken over from an earlier try took no time here, and its time already stands in that try's line
  const events = journal.read(filter).filter((e) => typeof e.ms === "number" && !e.resumed);
  const groups = new Map<string, StepEvent[]>();
  for (const e of events) {
    const key = `${e.cell} ${e.step}`;
    const list = groups.get(key);
    if (list) list.push(e);
    else groups.set(key, [e]);
  }
  const out: StepTiming[] = [];
  for (const [key, list] of groups) {
    const [cell, step] = key.split(" ") as [string, string];
    const msList = list.map((e) => e.ms).sort((a, b) => a - b);
    const spend = list.reduce<TotalSpend>((sum, e) => addSpend(sum, e), { costUsd: 0 });
    out.push({
      cell,
      step,
      executor: list[list.length - 1]!.executor ?? "?",
      runs: list.length,
      medianMs: Math.round(pick(msList, 0.5)),
      p90Ms: Math.round(pick(msList, 0.9)),
      worstMs: Math.round(msList[msList.length - 1] ?? 0),
      totalMs: msList.reduce((a, b) => a + b, 0),
      totalUsd: Number(spend.costUsd.toFixed(4)),
      price: priceText(spend),
      failures: list.filter((e) => e.status === "failed" || e.status === "needs_human").length,
      skipped: list.filter((e) => e.status === "skipped").length,
    });
  }
  return out.sort((a, b) => b.totalMs - a.totalMs);
}

/** The slowest recent runs, end to end — what a person actually waits for. */
export function runTimings(journal: JournalPort, filter?: { cell?: string; since?: string; limit?: number }): RunTiming[] {
  const byRun = new Map<string, StepEvent[]>();
  for (const e of journal.read(filter)) {
    const list = byRun.get(e.runId);
    if (list) list.push(e);
    else byRun.set(e.runId, [e]);
  }
  return [...byRun.entries()]
    .map(([runId, list]) => ({
      runId,
      cell: list[0]!.cell,
      steps: list.length,
      totalMs: list.reduce((a, e) => a + (e.ms ?? 0), 0),
      startedAt: list.map((e) => e.ts).sort()[0] ?? "",
    }))
    .sort((a, b) => b.totalMs - a.totalMs);
}

const human = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);

export function renderTimings(steps: StepTiming[], runs: RunTiming[]): string {
  if (!steps.length) return "no step has run yet — there is no time to report, and saying so is the point";
  const w = (s: string, n: number) => s.padEnd(n).slice(0, n);
  const lines = [
    `${w("cell/step", 34)} ${w("by", 7)} ${w("runs", 5)} ${w("median", 9)} ${w("p90", 9)} ${w("worst", 9)} ${w("total", 10)} price`,
    "-".repeat(96),
  ];
  for (const s of steps) {
    lines.push(
      `${w(`${s.cell}/${s.step}`, 34)} ${w(s.executor, 7)} ${w(String(s.runs), 5)} ${w(human(s.medianMs), 9)} ${w(human(s.p90Ms), 9)} ${w(human(s.worstMs), 9)} ${w(human(s.totalMs), 10)} ${s.price || "-"}` +
        (s.failures ? `  ! ${s.failures} not-ok` : "") +
        (s.skipped ? `  · ${s.skipped} skipped (nothing to do)` : ""),
    );
  }
  const slowest = steps[0]!;
  lines.push("", `slowest by total time: ${slowest.cell}/${slowest.step} - ${human(slowest.totalMs)} over ${slowest.runs} run(s)`);
  const gap = slowest.medianMs > 0 ? slowest.worstMs / slowest.medianMs : 0;
  if (gap >= 3) lines.push(`its worst run is ${gap.toFixed(1)}x its median - the tail is the thing to look at, not the average`);
  if (runs.length) {
    lines.push("", "slowest runs end to end:");
    for (const r of runs.slice(0, 5)) lines.push(`   ${human(r.totalMs)}  ${r.cell}  ${r.steps} step(s)  ${r.startedAt}`);
  }
  return lines.join("\n");
}
