// step "ask" — read the prebuilt graph into the overview the landing map draws.
//
// It used to answer questions as well, and that was the cut made on 2026-08-02 (LAYERS R8). The two
// halves lived at different speeds: parsing a 6 MB graph.json costs ~36 ms and produces the SAME
// overview until somebody rebuilds the file, while answering a question costs milliseconds and produces
// a different answer every time. Sharing a cell meant every question paid for a map it did not use, and
// every map render was triggered by a question nobody had asked it to draw. The questions live in
// `code-graph-query` now.
//
// What is left is a storefront in the plain sense: what it holds between requests is a drawn page,
// which is owed to nobody — and `max_age_ms` on the route is what keeps the parse off the critical path
// of a reload. Zero LLM, read-only, no declared effect.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { gatherGraph, type GraphState } from "./gather.js";

export interface MapAnswer {
  state: GraphState;
}

export default async function ask(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as { graphPath?: string };
  return { output: { state: gatherGraph({ graphPath: cfg.graphPath ?? "" }) } satisfies MapAnswer };
}
