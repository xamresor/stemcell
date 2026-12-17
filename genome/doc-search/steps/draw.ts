// step "draw" — the console, the answer as JSON, and the passage as text.
//
// All three are written on every run, even when they are empty. A render route serves the file the
// workflow just produced, so leaving last request's search.json on disk would answer this request with
// the previous person's question — the most quietly wrong thing a page can do.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { AskAnswer } from "./ask.js";
import { renderDocs, type ViewUrls } from "./view.js";

export default async function draw(ctx: StepContext): Promise<StepResult> {
  const a = ctx.state.ask as AskAnswer;
  const urls = ctx.config as ViewUrls;
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "docs.html");
  const results = join(ctx.paths.cellOut, "search.json");
  const doc = join(ctx.paths.cellOut, "doc.txt");
  writeFileSync(page, renderDocs(a.state, { ...urls }));
  writeFileSync(results, JSON.stringify({ q: a.q, mode: a.mode, hits: a.hits, ...(a.searchError ? { error: a.searchError } : {}) }, null, 2));
  writeFileSync(doc, a.doc);
  return { output: { hits: a.hits.length, q: a.q, files: a.state.files ?? null }, evidence: [page, results, doc] };
}
