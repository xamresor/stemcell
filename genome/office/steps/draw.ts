// step "draw" — the page shell, plus the roster the page's own JavaScript eats.
//
// The office is a projection twice over: the shell is a pure string, and everything that moves in it is
// driven by the journal through /events. The honesty rule lives in the page, not here — no event, no
// animation — and this step's only job is to hand it real numbers.
//
// The roster is a re-shaping of the organism view into the field names the page has always used, and
// that mapping is exactly the kind of thing a genome is for: layer 2 says what is true, the cell decides
// what its own page calls it.
//
// One number genuinely changed meaning in the port. v2 read a per-cell budget ledger, so a single
// exhausted cell slept at its desk. v3 has one pool for the organism (invariant 9: two cells cannot
// promise one euro), so the zZ marker is now organism-wide — when the pool is spent, everybody sleeps,
// which is what actually happens.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OrganismView, StepContext, StepResult } from "@stem-cell/cell";
import { renderOffice } from "./office.js";

export interface RosterCell {
  cell: string;
  domain: string;
  depth: number;
  dead: number;
  lastStatus?: string;
  lastEventAgoMs?: number;
  budget: { spent: number; limit: number };
}

export function roster(view: OrganismView | undefined, nowMs: number): { cells: RosterCell[]; openNeedsHuman: number } {
  const t: Pick<OrganismView["totals"], "spentUsd" | "assumedUsd" | "limitUsd" | "waitingForAPerson"> = view?.totals ?? { spentUsd: 0, limitUsd: 0, waitingForAPerson: 0 };
  return {
    cells: (view?.cells ?? []).map((c) => ({
      cell: c.name,
      domain: c.domain,
      depth: c.backlog,
      dead: c.dead,
      ...(c.lastStatus !== undefined ? { lastStatus: c.lastStatus } : {}),
      ...(c.lastEventTs !== undefined ? { lastEventAgoMs: Math.max(0, nowMs - Date.parse(c.lastEventTs)) } : {}),
      budget: { spent: t.spentUsd + (t.assumedUsd ?? 0), limit: t.limitUsd },
    })),
    openNeedsHuman: t.waitingForAPerson,
  };
}

export default async function draw(ctx: StepContext): Promise<StepResult> {
  const view = ctx.state.look as OrganismView | undefined;
  const cfg = ctx.config as { dashboardUrl?: string; inboxUrl?: string };
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "office.html");
  const rosterPath = join(ctx.paths.cellOut, "roster.json");
  writeFileSync(page, renderOffice({ ...cfg }));
  writeFileSync(rosterPath, JSON.stringify(roster(view, Date.now()), null, 2));
  return { output: { workers: view?.cells?.length ?? 0 }, evidence: [page, rosterPath] };
}
