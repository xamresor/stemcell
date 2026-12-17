// code-graph reads a prebuilt graphify graph only — so it's testable against a tiny synthetic
// graph.json on disk. Covers the overview gather (counts/tally) and the honesty rule (render is
// read-only, textContent not innerHTML).
//
// The query argv builder moved to code-graph-query on 2026-08-02, and its tests moved with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherGraph } from "../steps/gather.js";
import { renderGraph } from "../steps/view.js";

function tinyGraph(): string {
  const g = {
    built_at_commit: "deadbeefcafe",
    nodes: [
      { id: "a", type: "file", domain: "bus", source_file: "genome/src/bus.ts" },
      { id: "b", type: "class", domain: "bus", source_file: "genome/src/bus.ts" },
      { id: "c", type: "method", domain: "gather", source_file: "cells/crm-view/src/gather.ts" },
      { id: "d", type: "domain", domain: "bus", source_file: "" },
    ],
    links: [
      { source: "a", target: "b", relation: "contains", confidence: "EXTRACTED" },
      { source: "b", target: "c", relation: "calls", confidence: "INFERRED" },
    ],
  };
  const dir = mkdtempSync(join(tmpdir(), "cg-"));
  const p = join(dir, "graph.json");
  writeFileSync(p, JSON.stringify(g));
  return p;
}

test("gather: overview counts nodes/edges and tallies types/domains/modules", () => {
  const s = gatherGraph({ graphPath: tinyGraph() });
  assert.equal(s.exists, true);
  assert.equal(s.nodeCount, 4);
  assert.equal(s.edgeCount, 2);
  assert.equal(s.builtAtCommit, "deadbeefcafe");
  assert.equal(s.types.find((t) => t.key === "file")?.count, 1);
  // domain tally excludes the 'domain'-type node, so bus = 2 (file + class), not 3
  assert.equal(s.domains.find((d) => d.key === "bus")?.count, 2);
  // module derivation: cells/<name> vs genome
  assert.ok(s.modules.some((m) => m.key === "cells/crm-view"));
  assert.ok(s.modules.some((m) => m.key === "genome"));
  assert.equal(s.relations.find((r) => r.key === "calls")?.count, 1);
});

test("gather: a missing graph yields an empty (not crashing) overview", () => {
  const s = gatherGraph({ graphPath: "/no/such/graph.json" });
  assert.equal(s.exists, false);
  assert.equal(s.nodeCount, 0);
});

test("honesty: render is read-only and never uses innerHTML", () => {
  const html = renderGraph(gatherGraph({ graphPath: tinyGraph() }), {});
  assert.ok(html.includes("const S ="));
  assert.ok(!/\.innerHTML\s*=/.test(html), "data goes through textContent, not innerHTML");
  assert.ok(html.includes('href="viz/kb-graph.html"'), "links to the interactive map, relatively — the door mounts this cell under /cell/code-graph/");
});

// The cut of 2026-08-02: this page keeps the query PANEL, because that is where a person looks for it,
// but the answer comes from the other cell. If this ever fetched a path on its own base again, the map
// would be re-parsing 6 MB per question — which is the whole reason for the cut.
test("the query panel asks the OTHER cell, so a question does not re-parse the map", () => {
  const html = renderGraph(gatherGraph({ graphPath: tinyGraph() }), {});
  assert.match(html, /const QUERY_URL = "\/cell\/code-graph-query\/"/, "the default address of the question half");
  assert.ok(!/fetch\("query\?/.test(html), "the old same-cell fetch is gone");
  assert.match(html, /fetch\(QUERY_URL\+"answer\.txt\?"/);
});
