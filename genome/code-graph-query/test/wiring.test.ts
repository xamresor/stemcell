// The question half through layer 2: a real run, and the manifest promise that it is not a second map.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, parseManifest } from "@stem-cell/cell";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-cgq-"));
  const graph = join(root, "graph.json");
  writeFileSync(graph, JSON.stringify({ nodes: [], links: [] }));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "code-graph-query.json"), JSON.stringify({ graphPath: graph, queryTimeoutMs: 2000 }));

  const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  return { root, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("the manifest is the question half and says so: no map, no boot snapshot, no effects", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, [], "graphify has no write path and reaches no network");
  assert.deepEqual(m.produces, [], "a page is not woken by the wire, and it puts nothing on it");
  assert.equal(m.serve!.snapshot, false, "there is no question to answer when the door opens");
  assert.deepEqual(m.serve!.routes.map((r) => r.path).sort(), ["/", "/answer.txt"]);
  assert.equal(m.serve!.routes.find((r) => r.path === "/viz/"), undefined, "the interactive map stayed with code-graph");
  assert.ok(!m.health!.paths!.includes("{{config.vizDir}}"), "and so did the directory it lives in");
});

test("a run with no question draws an empty page rather than nothing", async () => {
  const f = fixture();
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: f.root, medium: f.medium });
  const receipt = await cell.render({}, "tick:idle");

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.evidence.length, 2, "the page and the plain-text answer, both written every run");
  const txt = receipt.evidence.find((p) => p.endsWith("answer.txt"))!;
  assert.equal(readFileSync(txt, "utf8"), "", "a leftover answer would reply to this request with the previous person's question");
  f.cleanup();
});

// graphify is a real binary this machine may not have; the point of the assertion is that a question
// the tool cannot answer is still an ANSWER — the run stays ok and the page carries the reason.
test("a question the tool cannot answer is a bad question, not a broken cell", async () => {
  const f = fixture();
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: f.root, medium: f.medium });
  const receipt = await cell.render({ query: { kind: "path", a: "OnlyOne" } }, "tick:bad");

  assert.equal(receipt.status, "ok", "a bad question must not fail the run");
  const txt = readFileSync(receipt.evidence.find((p) => p.endsWith("answer.txt"))!, "utf8");
  assert.match(txt, /needs two symbols/);
  f.cleanup();
});
