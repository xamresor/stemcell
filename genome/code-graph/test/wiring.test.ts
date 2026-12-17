// The cell through layer 2, and the one route worth exercising for real: the static map directory.
// A traversal guard written per cell is a traversal guard written wrong once — v2 had three copies and
// one of them missed a symlink out of the served tree.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, parseManifest, serveCell } from "@stem-cell/cell";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-graph-"));
  const viz = join(root, "graphify-out");
  mkdirSync(viz, { recursive: true });
  writeFileSync(join(viz, "kb-graph.html"), "<h1>the map</h1>");
  writeFileSync(join(viz, "graph.json"), JSON.stringify({ nodes: [{ id: "a", type: "file" }, { id: "b", type: "file" }], edges: [{ from: "a", to: "b" }] }));
  writeFileSync(join(root, "secret.txt"), "not for the web");

  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(
    join(root, "out", "config", "cells", "code-graph.json"),
    JSON.stringify({ graphPath: join(viz, "graph.json"), vizDir: viz }),
  );

  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  return { root, viz, clock, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("the manifest declares both things it needs from the machine and cannot ship", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.health!.paths, ["{{config.graphPath}}", "{{config.vizDir}}"]);
  assert.deepEqual(m.produces, []);
  assert.deepEqual(m.effects, []);
  assert.equal(m.serve!.routes.find((r) => r.path === "/query"), undefined, "questions are code-graph-query's since 2026-08-02");
  const viz = m.serve!.routes.find((r) => r.path === "/viz/")!;
  assert.equal(viz.kind, "static");
  assert.equal(viz.dir, "{{config.vizDir}}");
});

test("a tick draws the map from wherever this deployment keeps the graph", async () => {
  const f = fixture();
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: f.root, medium: f.medium });
  const receipt = await cell.render({}, "tick:map");

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.evidence.length, 1, "one page: the answer file left with the query half on 2026-08-02");
  const html = readFileSync(receipt.evidence.find((p) => p.endsWith("map.html"))!, "utf8");
  assert.match(html, /const S =/);
  f.cleanup();
});

test("the interactive map is served from graphify's directory, and nothing beside it is", async () => {
  const f = fixture();
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: f.root, medium: f.medium });
  const s = await serveCell(cell, { journal: f.medium.journal, clock: f.medium.clock, delivery: f.medium.delivery, port: 0, snapshot: false, log: () => {} });
  const url = `http://127.0.0.1:${s.port}/cell/code-graph`;

  assert.match(await (await fetch(`${url}/viz/kb-graph.html`)).text(), /the map/);
  const escape = await fetch(`${url}/viz/%2e%2e/secret.txt`);
  assert.ok([400, 404].includes(escape.status), "what must never happen is 200");

  await s.close();
  f.cleanup();
});
