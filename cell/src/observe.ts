// What the organism can say about itself, and who is allowed to ask.
//
// An observer cell — the inbox, the dashboard, the nurse — does one thing: it reads projections of the
// journal and draws them. In v2 each of them read the log, the spool and the budget ledger directly,
// which meant three cells knew where those files live and how they are shaped. Invariant 7 says the
// opposite: one journal, one run-record writer, and every projection reads THOSE.
//
// So reading is a declaration, exactly like housekeeping is. A cell says `executor = "observe"` and
// which view it wants, layer 2 computes it from the ports, and the step's output is data. The cell
// never sees a port, cannot reach past its view, and cannot read another cell's private files —
// because there are none to read.
//
// What stays the cell's own is the only part that is a judgement: what to show, and how.
import { join } from "node:path";
import type { BudgetPort, DeliveryPort, JournalPort, StepEvent } from "@stem-cell/medium";
import { OBSERVATION_VIEWS, type StepDef } from "./manifest.js";
import type { AnyRegistry, CellEntry } from "./registry.js";
import { humanInbox, measuredStability, runsInLastHour, shadowEvidence, type InboxItem, type ShadowEvidence } from "./projections.js";
import { readCodes, type Dtc } from "./diagnostics.js";
import type { Policy } from "./config.js";
import { priceText } from "./spend.js";
import type { StepContext, StepFn, StepResult } from "./steps.js";
import { cellAnatomy, readRunSummaries, type CellAnatomy, type RunSummary } from "./view-anatomy.js";
import { leadsView } from "./view-leads.js";
import { runsView } from "./view-runs.js";

export * from "./view-anatomy.js";
export * from "./view-leads.js";
export * from "./view-runs.js";

/**
 * The closed catalogue of views, re-exported from the manifest, which OWNS it.
 *
 * One definition, validated at parse time and switched on at run time — see the note on
 * `OBSERVATION_VIEWS` for why the list stays closed while the thresholds moved out to `Policy`.
 */
export const OBSERVATIONS = OBSERVATION_VIEWS;
export type Observation = (typeof OBSERVATIONS)[number];

export interface CellSummary {
  name: string;
  domain: string;
  workflow: string;
  version?: string;
  consumes: string[];
  produces: string[];
  /** pending + processing: what this cell still owes */
  backlog: number;
  dead: number;
  /** runs started in the last hour, against the cell's own ceiling */
  runsLastHour: number;
  maxRunsPerHour?: number;
  lastEventTs?: string;
  /** the outcome of the last step this cell logged — what a page shows as a red bubble */
  lastStatus?: "ok" | "failed" | "needs_human" | "skipped";
  /** open needs_human items belonging to this cell */
  waitingForAPerson: number;
  /** how many steps this cell's workflow has — the complexity the nurse judges */
  complexity?: number;
  /**
   * Measured stability per step, and `measured: undefined` where there is not enough evidence yet.
   *
   * That distinction is the whole discipline: insufficient evidence is not a verdict, which is why the
   * word for "we have not looked enough" is unknown rather than no.
   *
   * `shadow` is the other, stronger measurement: how many times a real code path ran beside the ai one
   * and how many times they agreed. Stability says the step keeps giving the same answer; shadow says
   * somebody's code reproduced it. Only the second licenses a promotion, and it is carried here as DATA
   * so the cell that decides — the nurse — can decide from an observation instead of reaching for the
   * journal itself (invariant 7).
   */
  stability?: { step: string; executor: string; measured?: number; shadow?: ShadowEvidence }[];
  /**
   * The cell's console-tab declaration, carried through so a nav can be a PROJECTION of the manifests.
   * Plug in a cartridge with a [ui] block and its tab appears; remove it and the tab goes. Nobody
   * maintains a list of pages, which is the only way a list of pages stays true.
   */
  ui?: { tab: string; group?: string; icon?: string; port?: number; order?: number };
}

export interface OrganismView {
  cells: CellSummary[];
  /**
   * Types this organism announces on a TIMER rather than from a cell.
   *
   * Part of the shape, and easy to forget: composition is `produces[] ∩ consumes[]`, but a scheduled
   * occasion is produced by `config/schedule.json` and by no cell at all. Anything judging the wiring
   * from `produces[]` alone concludes that every scheduled cell waits for a message nobody sends —
   * which is how a nurse ends up crying wolf about `task.ops.sweep_due`, the type that wakes her.
   */
  scheduled: string[];
  totals: {
    cells: number;
    backlog: number;
    dead: number;
    waitingForAPerson: number;
    spentUsd: number;
    /** taken for calls whose price nobody knows; absent when there are none */
    assumedUsd?: number;
    limitUsd: number;
    /** the limit for any 24 hours, when this instance has one */
    dayLimitUsd?: number;
    /** cartridges that shipped but are switched off in this deployment — counted, not listed */
    disabled: number;
  };
}

export interface CellView {
  name: string;
  found: boolean;
  summary?: CellSummary;
  /** the last events of this cell, newest last — the same lines every projection reads, each with its price in words */
  recent: (StepEvent & { price: string })[];
  /** measured stability per step, or undefined where there is not enough evidence yet */
  stability: { step: string; measured?: number }[];
  waiting: InboxItem[];
  /** what the cell is MADE OF — from its manifest and config, when the deps say where they are */
  anatomy?: CellAnatomy;
  /** the engine's run records for this cell, newest first */
  runs: RunSummary[];
}

/**
 * How far back the views look for work waiting on a person.
 *
 * Not a retention policy and not a deletion: the journal keeps everything. It is a display window, and it
 * exists because pairing a needs_human run with a later ok run is a scan. Ninety days is long enough that
 * anything older is not "waiting for a person" — it is forgotten, and a page saying otherwise is noise.
 *
 * **It is passed in, not known here** (2026-08-02). Ninety days is a judgement about how long a person's
 * attention is worth chasing, and that is not a thing the observation layer decides on everyone's behalf.
 * It lives in `config/organism.json` under `policy.inboxWindowDays`, with the shipped default in
 * `DEFAULT_POLICY`. This module counts; somebody else says where the line is.
 */
const inboxSince = (nowMs: number, windowDays: number): string => new Date(nowMs - windowDays * 86_400_000).toISOString();

export interface ObserveDeps {
  journal: JournalPort;
  delivery: DeliveryPort;
  budget: BudgetPort;
  registry: AnyRegistry;
  nowMs: number;
  /** the thresholds this layer is TOLD rather than knows — see `Policy` in config.ts */
  policy: Policy;
  /** occasion types the schedule emits; absent = this instance has no schedule */
  scheduledTypes?: string[];
  /**
   * Whether THIS DEPLOYMENT runs a cartridge. The registry knows what shipped; only the instance's
   * `out/config/cells/<name>.json` knows what is switched on here. Absent = everything counts, which is
   * what a test with a static registry wants. Added 2026-09-09 after the first landing on a shared server
   * showed 21 cells on the overview while 9 of them were switched off in that deployment.
   */
  isEnabled?: (cell: string) => boolean;
  /**
   * Where the genome and this instance's data live, for the one view that shows a cell's ANATOMY: its
   * manifest (steps, prompt, effects), its merged configuration with secrets redacted, and its run records.
   * Absent = the cell view answers with events only, which is what a static-registry test wants (2026-09-10).
   */
  orgRoot?: string;
  instanceRoot?: string;
  /**
   * Where the ENGINE keeps step records (`record = "output"`): `<instance>/out/cells`. The records are the
   * engine's artifact, written in one place with one shape (steps.ts), which is what lets a view read them
   * without knowing any cartridge's own files — the same standing as the journal, and the reason the leads
   * view is a projection rather than a page rummaging through another cell's directory (2026-09-09).
   */
  recordsRoot?: string;
}

const lastEventTs = (events: StepEvent[]): string | undefined => events[events.length - 1]?.ts;

/**
 * How much shadow evidence this step has, over the policy's window. A MEASUREMENT and nothing else:
 * how many comparisons happened and how many agreed. What counts as enough, and what a clean window
 * earns, is somebody else's call — see `genome/nurse/steps/maturation.ts`.
 */
function shadowWindow(d: ObserveDeps, cell: string, step: string): ShadowEvidence {
  const { window } = d.policy.codability;
  return shadowEvidence(d.journal.read({ cell, step, limit: window * 5 }), window);
}

function summarize(d: ObserveDeps, entry: CellEntry, waiting: InboxItem[]): CellSummary {
  // The last event and its status is all a summary needs from history. Reading the whole log per cell is
  // what made the organism view take 1758 ms over a hundred thousand events.
  const events = d.journal.read({ cell: entry.name, limit: 1 });
  const seen = lastEventTs(events);
  const last = events[events.length - 1];
  return {
    name: entry.name,
    domain: entry.domain,
    workflow: entry.workflow,
    ...(entry.cell_version !== undefined ? { version: entry.cell_version } : {}),
    consumes: entry.consumes,
    produces: entry.produces,
    backlog: d.delivery.depth(entry.name),
    dead: d.delivery.deadCount(entry.name),
    runsLastHour: runsInLastHour(d.journal, entry.name, d.nowMs),
    ...(entry.max_runs_per_hour !== undefined ? { maxRunsPerHour: entry.max_runs_per_hour } : {}),
    ...(seen !== undefined ? { lastEventTs: seen } : {}),
    ...(last?.status !== undefined ? { lastStatus: last.status } : {}),
    waitingForAPerson: waiting.filter((i) => i.cell === entry.name).length,
    ...(entry.steps !== undefined ? { complexity: entry.steps.length } : {}),
    ...(entry.steps !== undefined
      ? {
          stability: entry.steps.map((st) => {
            const { window, minRuns } = d.policy.codability;
            const measured = measuredStability(d.journal, entry.name, st.name, window, minRuns);
            return { step: st.name, executor: st.executor, ...(measured !== undefined ? { measured } : {}), shadow: shadowWindow(d, entry.name, st.name) };
          }),
        }
      : {}),
    ...(entry.ui !== undefined ? { ui: entry.ui } : {}),
  };
}

/** Every cell the registry knows, with what it owes and what it spent. Read-only, computed, no state. */
export function organismView(d: ObserveDeps): OrganismView {
  const waiting = humanInbox(d.journal, inboxSince(d.nowMs, d.policy.inboxWindowDays));
  const shipped = d.registry.all();
  const running = d.isEnabled ? shipped.filter((c) => d.isEnabled!(c.name)) : shipped;
  const cells = running.map((c) => summarize(d, c, waiting));
  const assumedUsd = d.budget.assumed?.();
  const dayLimitUsd = d.budget.dayLimit?.();
  return {
    cells,
    scheduled: [...(d.scheduledTypes ?? [])].sort(),
    totals: {
      cells: cells.length,
      disabled: shipped.length - running.length,
      backlog: cells.reduce((s, c) => s + c.backlog, 0),
      dead: cells.reduce((s, c) => s + c.dead, 0),
      waitingForAPerson: waiting.length,
      spentUsd: d.budget.spent(),
      ...(assumedUsd ? { assumedUsd } : {}),
      limitUsd: d.budget.limit(),
      ...(dayLimitUsd !== undefined ? { dayLimitUsd } : {}),
    },
  };
}

/** One cell by name — a status window. `found: false` rather than a throw: a page asks about typos. */
export function cellView(d: ObserveDeps, name: string, recent = 20): CellView {
  const entry = d.registry.get(name);
  const events = d.journal.read({ cell: name, limit: recent });
  const waiting = humanInbox(d.journal, inboxSince(d.nowMs, d.policy.inboxWindowDays)).filter((i) => i.cell === name);
  // The page must open on a BROKEN deployment too — a secret in a config file makes the boot gate refuse the
  // cell, and the anatomy page is where a person would go to see why. So "is it enabled" may fail here,
  // and a failure reads as "not enabled", never as a page that will not draw.
  const enabled = ((): boolean => { try { return d.isEnabled ? d.isEnabled(name) : true; } catch { return false; } })();
  const anatomy = d.orgRoot && name ? cellAnatomy(d.orgRoot, d.instanceRoot ?? d.orgRoot, name, enabled) : undefined;
  const runs = d.instanceRoot && name ? readRunSummaries(join(d.instanceRoot, "runs", name)) : [];
  if (!entry && !events.length && !anatomy) return { name, found: false, recent: [], stability: [], waiting: [], runs: [] };
  const steps = [...new Set(events.map((e) => e.step))];
  return {
    name,
    found: true,
    ...(entry ? { summary: summarize(d, entry, waiting) } : {}),
    recent: events.map((e) => ({ ...e, price: priceText(e) })),
    stability: steps.map((step) => {
      const measured = measuredStability(d.journal, name, step);
      return { step, ...(measured !== undefined ? { measured } : {}) };
    }),
    waiting,
    ...(anatomy ? { anatomy } : {}),
    runs,
  };
}

export interface InboxProjection {
  open: InboxItem[];
  cells: string[];
}

/** Everything waiting for a person, and which cells are waiting. */
export function inboxProjection(d: ObserveDeps): InboxProjection {
  const open = humanInbox(d.journal, inboxSince(d.nowMs, d.policy.inboxWindowDays));
  return { open, cells: [...new Set(open.map((i) => i.cell))].sort() };
}

export interface CodesProjection {
  standing: Dtc[];
}

/**
 * Compute the view a step declared.
 *
 * The `cell` view needs a name, and it comes from the envelope — `input.cell`, or `input.query.cell`
 * for a page that was opened with `?cell=x`. A view of nothing in particular is not an error: it is a
 * `found: false` a page can render as "no such cell".
 */
export function makeObserveExecutor(deps: Omit<ObserveDeps, "nowMs"> & { now: () => number }): StepFn {
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    const d: ObserveDeps = { ...deps, nowMs: deps.now() };
    switch (step.view) {
      case "inbox":
        return { output: inboxProjection(d) };
      case "organism":
        return { output: organismView(d) };
      case "leads":
        return { output: leadsView(d.recordsRoot) };
      case "codes":
        return { output: { standing: readCodes(d.journal, { confirmAfter: d.policy.confirmAfter }) } satisfies CodesProjection };
      case "runs": {
        // the page's query string: ?cell=x&status=failed&limit=50 — anything else is ignored, not an error
        const query = (ctx.input.query ?? {}) as Record<string, unknown>;
        const cell = String(query.cell ?? "").trim();
        const status = String(query.status ?? "").trim();
        const limit = Number(query.limit ?? 100);
        const pages = query.pages === "1" || query.pages === true;
        return {
          output: runsView(d.journal, {
            ...(cell ? { cell } : {}),
            ...(status === "ok" || status === "needs_human" || status === "failed" ? { status } : {}),
            limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 500) : 100,
            ...(pages ? { pages } : {}),
          }),
        };
      }
      case "cell": {
        const query = ctx.input.query as Record<string, unknown> | undefined;
        const name = String(ctx.input.cell ?? query?.cell ?? "").trim();
        return { output: cellView(d, name) };
      }
      default:
        throw new Error(`step "${step.name}": unknown observation ${JSON.stringify(step.view)}`);
    }
  };
}
