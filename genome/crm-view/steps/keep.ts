// step "keep" — hold the last state crm-gather sent, so a reload costs nothing.
//
// This is the storefront half of the cut of 2026-08-02, and the state it keeps is exactly the kind
// LAYERS R8 says a storefront may hold: what is on the screen. Losing it costs one scheduled refresh
// and nothing else — no work is owed to anybody, and nothing downstream is waiting on it.
//
// Two ways in, one shape out:
//   an envelope arrived  `task.crm.gathered` carries a fresh state → keep it, draw it
//   somebody reloaded    a render with no input → draw what was last kept
//
// A page that has never been sent anything says so. An empty table would read as "no candidates",
// which is a different and much worse sentence than "nothing has been gathered yet".
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { CrmState } from "../../../contracts/crm.js";

export const keptPath = (paths: StepContext["paths"]): string => join(paths.cellOut, "kept.json");

export function readKept(path: string): CrmState | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as CrmState;
  } catch {
    // A half-written file is one refresh away from being right again; a crash here would take the whole
    // page down for a person who only wanted to look at it.
    return undefined;
  }
}

/** A fresh state has counts and a stamp. Anything else on the wire is not one, and is not kept. */
export function looksLikeState(v: unknown): v is CrmState {
  const s = v as CrmState | undefined;
  return !!s && typeof s === "object" && typeof s.generatedAt === "string" && !!s.counts && Array.isArray(s.candidacies);
}

export default async function keep(ctx: StepContext): Promise<StepResult> {
  const path = keptPath(ctx.paths);
  const incoming = ctx.input as unknown;
  mkdirSync(ctx.paths.cellOut, { recursive: true });

  if (looksLikeState(incoming)) {
    writeFileSync(path, JSON.stringify(incoming, null, 2));
    return { output: { ...incoming, fresh: true }, evidence: [path] };
  }

  const kept = readKept(path);
  if (!kept) {
    // Not needsHuman: nothing is broken and nobody has to decide anything. The scheduled refresh has
    // simply not run yet, and the page is going to say that in words.
    return { output: { fresh: false, empty: true } };
  }
  return { output: { ...kept, fresh: false } };
}
