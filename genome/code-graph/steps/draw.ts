// step "draw" — the landing map.
//
// It used to write an answer.txt as well, because this cell also answered questions. That half became
// `code-graph-query` on 2026-08-02, and the file went with it.
//
// (While reading the two together: the old return said `a.state.nodes` and `a.state.edges`, which do
// not exist — the fields are `nodeCount` and `edgeCount`, so the run output reported 0/0 for every map
// ever drawn. Nothing depended on it, which is exactly why it survived.)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { MapAnswer } from "./ask.js";
import { renderGraph, type ViewUrls } from "./view.js";

export default async function draw(ctx: StepContext): Promise<StepResult> {
  const a = ctx.state.ask as MapAnswer;
  const urls = ctx.config as ViewUrls;
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "map.html");
  writeFileSync(page, renderGraph(a.state, { ...urls }));
  return { output: { nodes: a.state.nodeCount, edges: a.state.edgeCount, exists: a.state.exists }, evidence: [page] };
}
