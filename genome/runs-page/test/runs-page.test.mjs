// runs-page: what is worth asserting is that the page shows the journal as RUNS — steps grouped, the worst
// outcome on top, the cost added up by layer 2 — that a filter in the query string reaches the observation,
// and that nothing from the journal reaches the page unescaped.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { renderRuns } from "../steps/draw.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-12-17T08:00:00.000Z");
const REGISTRY = new StaticRegistry([{ name: "runs-page", domain: "ops", workflow: "run-trace", consumes: [], produces: [], cell_contract_version: 1 }]);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-runspage-"));
  const clock = fixedClock(NOW - 60_000);
  const journal = new MemoryJournal(clock);
  const medium = { delivery: new MemoryDelivery({ clock }), journal, budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }), clock };
  const add = (runId, cell, step, extra = {}) => { journal.append({ runId, cell, step, executor: "code", ms: 12, outputHash: "h", ...extra }); clock.advance(1000); };
  add("run-a", "lead-triage", "brief");
  add("run-a", "lead-triage", "judge", { executor: "ai", ms: 3100, costUsd: 0.021 });
  add("run-a", "lead-triage", "verify");
  add("run-b", "mail-gateway", "send", { status: "failed", note: "<script>alert(1)</script> smtp refused" });
  add("run-c", "lead-letter", "write", { executor: "ai", status: "failed", countedUsd: 0.25, note: "timed out" });
  return {
    root,
    open: () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY }),
    cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("the manifest: a read-only tab that spends nothing", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.produces, []);
  assert.deepEqual(m.effects, []);
  assert.equal(m.ui?.tab, "Runs");
  assert.equal(m.steps.map((s) => s.executor).join(","), "observe,code");
  assert.ok(!m.needs.includes("model"));
});

test("the page lists runs with their steps, cost and outcome, newest first, and escapes what the journal says", async () => {
  const f = fixture();
  const receipt = await (await f.open()).render({ query: {} }, "look:all");
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const html = readFileSync(join(f.root, "out", "cells", "runs-page", "runs.html"), "utf8");
  assert.ok(html.indexOf("run-b") < html.indexOf("run-a"), "newest first");
  assert.match(html, /lead-triage/);
  assert.match(html, /judge/);
  assert.match(html, /\$0\.021/);
  assert.match(html, /price unknown, \$0\.25 counted/, "a call that was cut is not shown as free");
  assert.match(html, /class="st st-failed"/);
  assert.ok(!html.includes("<script>alert(1)</script>"), "a note from the journal is text, never markup");
  assert.match(html, /&lt;script&gt;/);
  f.cleanup();
});

test("a filter in the query string reaches the observation", async () => {
  const f = fixture();
  const receipt = await (await f.open()).render({ query: { status: "failed" } }, "look:failed");
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const html = readFileSync(join(f.root, "out", "cells", "runs-page", "runs.html"), "utf8");
  assert.match(html, /run-b/);
  assert.ok(!html.includes("run-a"), "an ok run is not on a page of failures");
  f.cleanup();
});

test("renderRuns is pure, and an empty journal says so in words", () => {
  const html = renderRuns({ runs: [], totals: { runs: 0, ok: 0, needsHuman: 0, failed: 0, costUsd: 0 }, cells: [], pageRuns: 0 }, NOW, {});
  assert.match(html, /No runs yet/);
});
