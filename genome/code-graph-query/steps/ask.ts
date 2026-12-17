// step "ask" — one question, one answer, and not a byte of the graph read here.
//
// This used to be half of code-graph's `ask`, which parsed the whole 6 MB graph.json into an overview
// on the way to answering a question that did not use it. graphify reads the file itself; this step's
// job is to work out WHICH question was asked and to refuse the ones that are not questions.
//
// The argv is built as ARGV, never as a shell string — a symbol name arriving from a page is data.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { runQuery, type QueryKind } from "./query.js";

const KINDS: QueryKind[] = ["explain", "path", "affected", "query"];

export interface Answer {
  kind?: QueryKind;
  a: string;
  b?: string;
  answer: string;
  ok: boolean;
  /** nobody asked anything — an empty page, not an error */
  idle: boolean;
}

export default async function ask(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as { graphPath?: string; queryTimeoutMs?: number };
  const query = (ctx.input.query ?? {}) as Record<string, unknown>;
  const raw = String(query.kind ?? "").trim();
  const kind = KINDS.includes(raw as QueryKind) ? (raw as QueryKind) : undefined;
  const a = String(query.a ?? "").trim();
  const b = String(query.b ?? "").trim();

  if (!kind) return { output: { a: "", answer: "", ok: true, idle: true } satisfies Answer };

  const r = await runQuery(kind, cfg.graphPath ?? "", a, b || undefined, cfg.queryTimeoutMs ?? 15_000);
  // A graph query IS work, and a bad one is a bad QUESTION rather than a broken cell: the page shows
  // the reason and the run stays ok, which is why nothing here throws.
  return { output: { kind, a, ...(b ? { b } : {}), answer: r.out || "(пусто)", ok: r.ok, idle: false } satisfies Answer };
}
