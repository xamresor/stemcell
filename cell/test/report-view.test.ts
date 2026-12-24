// What the owner's report is made of (2026-12-23): it has to see what stood for weeks, and to leave out the weather.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryJournal, type StepEvent } from "@stem-cell/medium";
import { DEFAULT_GOAL } from "../src/config.js";
import { writeRunLine } from "../src/run-line.js";
import { reportView, type ReportDeps } from "../src/view-report.js";

const NOW = Date.parse("2026-12-23T08:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK_AGO = new Date(NOW - 7 * DAY).toISOString();

/** Events by how long ago they were, oldest first. */
function told(rows: (Partial<StepEvent> & { ago: number })[], more: Partial<ReportDeps> = {}) {
  let at = NOW;
  const journal = new MemoryJournal({ now: () => at, sleep: () => Promise.resolve() });
  let n = 0;
  for (const { ago, ...e } of rows) {
    at = NOW - ago;
    journal.append({ runId: `r${++n}`, cell: "reader", step: "fetch", executor: "code", ms: 1, outputHash: "h", ...e });
    if (e.emitted) writeRunLine(journal, { cell: e.cell ?? "reader", runId: e.runId ?? `r${n}`, type: "t", outcome: "ok", ms: 1, spend: {}, trace: "x", source: "invoke", emitted: e.emitted as string[] });
  }
  return reportView({ journal, delivery: { waiting: () => ({ count: 0 }), deadCount: () => 0 }, budget: { spent: () => 1, limit: () => 3 }, nowMs: NOW, workers: [], standing: () => undefined, receipts: [], ...more }, WEEK_AGO);
}
const every = (from: number, to: number, step: number, e: Partial<StepEvent>) => Array.from({ length: Math.ceil((from - to) / step) }, (_, i) => ({ ago: from - i * step, ...e }));

test("a reader that stands is told with the day it began, and not with the day the report begins", () => {
  const stands = { status: "needs_human", note: "the feed changed" } as const;
  const { trouble, handed } = told([{ ago: 28 * DAY }, ...every(27 * DAY, 0, HOUR, stands)]);
  assert.deepEqual(trouble, [{ cell: "reader", step: "fetch", status: "needs_human", note: "the feed changed", times: 27 * 24, since: new Date(NOW - 27 * DAY).toISOString() }]);
  assert.deepEqual(handed, [], "a hundred open tasks of one trouble are one trouble");
});

test("what stood for days and goes well again is told once, and what lasted some minutes is not told", () => {
  const stood = every(27 * DAY, DAY, HOUR, { status: "failed", note: "no answer" });
  const again = { ago: DAY - HOUR };
  assert.deepEqual(told([{ ago: 28 * DAY }, ...stood, again]).trouble.map((t) => [t.since, t.until, t.times]), [[new Date(NOW - 27 * DAY).toISOString(), new Date(NOW - DAY + HOUR).toISOString(), 26 * 24]]);
  assert.deepEqual(told([{ ago: 3 * HOUR }, { ago: 2 * HOUR, status: "failed" }, { ago: HOUR }, { ago: 60_000, status: "failed" }]).trouble, []);
  assert.deepEqual(told([...every(20 * DAY, 10 * DAY, HOUR, { status: "failed" }), { ago: 9 * DAY }, { ago: DAY }]).trouble, [], "that was in an earlier report");
});

test("single tasks that wait for a person are counted by their words, until somebody has done them", () => {
  const ask = (n: number, ago: number) => ({ ago, runId: `letter:${n}:1`, step: "verify", status: "needs_human" as const, note: `order ${n} has no price` });
  const { handed, trouble } = told([ask(1, 5 * DAY), { ago: 4 * DAY, step: "verify" }, ask(2, 3 * DAY), { ago: 2 * DAY, step: "verify" }, ask(3, DAY), { ago: DAY - HOUR, runId: "letter:3:2", key: "letter:3:1", step: "verify" }]);
  assert.deepEqual(trouble, []);
  assert.deepEqual(handed, [{ cell: "reader", step: "verify", note: "order 2 has no price", times: 2, since: new Date(NOW - 5 * DAY).toISOString() }]);
});

test("the money: who took it, and what code has answered where the model was asked before", () => {
  const ai = (ago: number, costUsd: number) => ({ ago, cell: "judge", step: "sort", executor: "ai", costUsd });
  const code = { ago: DAY, cell: "judge", step: "sort", learned: 1 };
  const r = told([ai(20 * DAY, 0.02), ai(6 * DAY, 0.04), code, code, { ...code, unsure: true, costUsd: 0.03 }, { ...code, resumed: true }, { ago: HOUR, cell: "page", runId: "serve:page:1" }]);
  assert.deepEqual(r.saved, [{ cell: "judge", step: "sort", answers: 2, usd: 0.06 }]);
  assert.deepEqual([r.asked, r.price, r.budget], [2, "$0.07", { spentUsd: 1, limitUsd: 3 }]);
  const checked = told([ai(6 * DAY, 0.04), code, { ...code, canary: true, shadowMatched: true, costUsd: 0.04 }]);
  assert.deepEqual([checked.saved[0]!.answers, checked.asked], [1, 2], "an answer that the model was asked for as well, to check it, has saved nothing");
  assert.deepEqual(r.workers.map((w) => [w.cell, w.runs]), [["judge", 5]], "somebody who looks at a page is no work");
  const onPlan = told([{ ago: 6 * DAY, step: "sort", executor: "ai", onPlan: true }, { ago: DAY, step: "sort", learned: 1 }]);
  assert.deepEqual(onPlan.saved, [{ cell: "reader", step: "sort", answers: 1 }]);
});

test("a run that found nothing to do is a run, and one that announced something gave something", () => {
  const { workers } = told([{ ago: 2 * HOUR, emitted: [] }, { ago: HOUR, emitted: ["task.leads.collected"] }]);
  assert.deepEqual(workers.map((w) => [w.runs, w.gave]), [[2, 1]]);
});

test("what has left the machine is counted by kind, and how much of it a person had allowed", () => {
  const mail = { deed: { what: "mail", to: "anna@example.com" } };
  const { deeds } = told([], { receipts: [{ ...mail, approved: { by: "Anna" } }, mail, { deed: { what: "letters moved to trash", n: 12, to: "me" }, approved: { rule: "vouched" } }] });
  assert.deepEqual(deeds, [{ what: "letters moved to trash", times: 12, allowed: 0 }, { what: "mail", times: 2, allowed: 1 }]);
});

test("what waits, what was given up, and the steps that are on their way to code", () => {
  const r = told([], {
    workers: [{ name: "a", steps: ["sort"] }, { name: "b", steps: ["write"] }],
    delivery: { waiting: (c) => ({ count: c === "a" ? 2 : 0 }), deadCount: (c) => (c === "a" ? 1 : 0) },
    standing: (cell) => ({ version: cell === "a" ? 2 : 0, runs: 9, usd: 0, examples: 9, goal: DEFAULT_GOAL, checked: { judged: 50, matched: 48 }, ...(cell === "a" ? { state: "on" as const } : {}) }),
  });
  assert.deepEqual(r.queue, [{ cell: "a", waiting: 2, dead: 1 }]);
  assert.deepEqual(r.code.map((c) => [c.cell, c.state, c.version]), [["a", "on", 2]]);
});
