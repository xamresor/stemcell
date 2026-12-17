// step "ask" — the one place this cell talks to the index.
//
// Three questions, one step, because they are one question with three shapes: how is the collection
// (nobody asked anything), what matches this (a search), and show me that passage (a get). A page that
// asks all three needs one workflow, and a cell is one workflow.
//
// Read-only throughout: it queries a prebuilt on-device index and writes nothing to the world, which is
// why no effect is declared — the same posture as a page reading a projection. The query string is
// passed as argv and never as a shell string.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { gatherDocs, type DocState } from "./gather.js";
import { getDoc, search, type DocHit, type SearchMode } from "./query.js";

export interface AskAnswer {
  state: DocState;
  /** what was asked, so the page and the record agree about it */
  q: string;
  mode: SearchMode;
  hits: DocHit[];
  /** set when the index could be reached but refused the query */
  searchError?: string;
  file: string;
  doc: string;
}

interface Config {
  collection?: string;
  kbRoot?: string;
  maxResults?: number;
  searchTimeoutMs?: number;
  getTimeoutMs?: number;
}

export default async function ask(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as Config;
  const query = (ctx.input.query ?? {}) as Record<string, unknown>;
  const kbRoot = cfg.kbRoot ?? "";
  const collection = cfg.collection ?? "kb";
  const q = String(query.q ?? ctx.input.q ?? "").trim();
  const mode: SearchMode = String(query.mode ?? "fast") === "smart" ? "smart" : "fast";
  const file = String(query.file ?? ctx.input.file ?? "").trim();

  const state = await gatherDocs({ collection, kbRoot, ...(cfg.searchTimeoutMs !== undefined ? { healthTimeoutMs: 8000 } : {}) });

  const answer: AskAnswer = { state, q, mode, hits: [], file, doc: "" };
  if (q) {
    const r = await search(q, collection, mode, cfg.maxResults ?? 10, cfg.searchTimeoutMs ?? 60_000, kbRoot);
    answer.hits = r.hits;
    // An index that answered with something unparseable is not a crash and not an empty result: it is a
    // thing the page must be able to show, or somebody will conclude the corpus is empty.
    if (!r.ok) answer.searchError = (r.raw ?? "the index refused the query").slice(0, 500);
  }
  if (file) {
    const d = await getDoc(file, cfg.getTimeoutMs ?? 10_000, kbRoot);
    answer.doc = d.ok ? d.text : `(не удалось прочитать ${file})`;
  }
  return { output: answer };
}
