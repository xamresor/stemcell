// step "draw" — CrmState → one self-contained page, plus the same state as JSON.
//
// The page goes to the cell's own out/, which is where a `serve` route reads it from. Evidence is both
// files: a claimed page that was never written is needs_human, not a quietly empty tab.
//
// The state comes from `keep` now, not from a `gather` step in this cell: reading the card store is
// crm-gather's job since 2026-08-02, and this cell draws the last thing it was sent.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { CrmState } from "../../../contracts/crm.js";
import { renderCrm, type ViewUrls } from "./view.js";

export default async function draw(ctx: StepContext): Promise<StepResult> {
  const kept = ctx.state.keep as (CrmState & { fresh?: boolean; empty?: boolean }) | undefined;
  // Nothing has been gathered yet. An empty table would read as "no candidates", which is a different
  // and much worse sentence than "the refresh has not run" — so the page says the true one.
  if (!kept || kept.empty) {
    mkdirSync(ctx.paths.cellOut, { recursive: true });
    const page = join(ctx.paths.cellOut, "crm.html");
    const json = join(ctx.paths.cellOut, "crm.json");
    const msg = "картотека ещё не собрана — crm-gather не присылал состояния. Это не «нет кандидатов».";
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>картотека</title><body style="font:14px ui-monospace;padding:20px">${msg}</body>`);
    writeFileSync(json, JSON.stringify({ empty: true, why: msg }, null, 2));
    return { output: { empty: true, people: 0 }, evidence: [page, json] };
  }
  const state = kept as CrmState;
  const urls = ctx.config as ViewUrls;
  const html = renderCrm(state, { ...urls });
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "crm.html");
  const json = join(ctx.paths.cellOut, "crm.json");
  writeFileSync(page, html);
  writeFileSync(json, JSON.stringify(state, null, 2));
  return { output: { bytes: html.length, people: state?.counts?.people ?? 0 }, evidence: [page, json] };
}
