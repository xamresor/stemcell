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
import { loadJson, type BudgetPort, type DeliveryPort, type JournalPort, type StepEvent } from "@stem-cell/medium";
import { OBSERVATION_VIEWS, type StepDef } from "./manifest.js";
import type { AnyRegistry, CellEntry } from "./registry.js";
import { chainsOf, type Chain } from "./chains.js";
import { humanInbox, measuredStability, runsInLastHour, type InboxItem } from "./projections.js";
import { readCodes, type Dtc } from "./diagnostics.js";
import { DEFAULT_GOAL, type Goal, type Policy } from "./config.js";
import { readReceipts } from "./receipt.js";
import { priceText } from "./spend.js";
import type { StepContext, StepFn, StepResult } from "./steps.js";
import { cellAnatomy, readRunSummaries, type CellAnatomy, type RunSummary } from "./view-anatomy.js";
import { leadsView } from "./view-leads.js";
import { reportView, type ReportView } from "./view-report.js";
import { runsView } from "./view-runs.js";
import { fillAll, blank } from "./executors.js";
import { checksIn, codeOf, learnedOf, type Learned } from "./learned.js";
import { examine, goalFor, lessonFor, letAnswer, shownSoFar, standingOf, type CodeStanding, type SchoolDeps, type Shown, type StandingDeps } from "./lesson.js";

export * from "./view-anatomy.js";
export * from "./view-leads.js";
export * from "./view-report.js";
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
  workflow?: string;
  version?: string;
  consumes: string[];
  produces: string[];
  /** pending + processing: what this cell still owes */
  backlog: number;
  dead: number;
  /** a message lies there, the cell is at no other one, and it has not taken it for so long */
  untaken?: { type: string; key: string; ms: number };
  /** runs started in the last hour, against the cell's own ceiling */
  runsLastHour: number;
  maxRunsPerHour?: number;
  lastEventTs?: string;
  /** the outcome of the last step this cell logged — what a page shows as a red bubble */
  lastStatus?: "ok" | "failed" | "needs_human" | "skipped";
  /** open needs_human items belonging to this cell */
  waitingForAPerson: number;
  /** how many steps this cell has — the complexity the nurse judges */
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
  stability?: { step: string; executor: string; measured?: number; shadow?: Shown; goal?: Goal; code?: CodeStanding }[];
  /**
   * The cell's console-tab declaration, carried through so a nav can be a PROJECTION of the manifests.
   * Plug in a cartridge with a [ui] block and its tab appears; remove it and the tab goes. Nobody
   * maintains a list of pages, which is the only way a list of pages stays true.
   */
  ui?: { tab: string; group?: string; icon?: string; port?: number; order?: number };
}

export interface OrganismView {
  cells: CellSummary[];
  /** workers that do one thing together, each chain in the order its messages go */
  chains: Chain[];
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
  /** the steps of this worker that could be answered by code one day, and how far each of them is (lesson.ts) */
  learning: (CodeStanding & { step: string })[];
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
  /** the steps whose code is no longer trusted, and what the views about learning need besides (lesson.ts) */
  school?: Omit<SchoolDeps, "now">;
}

const lastEventTs = (events: StepEvent[]): string | undefined => events[events.length - 1]?.ts;

/** Code that answers beside a step's model: what is good enough for it here, and what it has shown. Also for a draft that this machine did not write. */
function besideTheModel(d: ObserveDeps, cell: string, step: string, code: CodeStanding | undefined): { shadow: Shown; goal: Goal } {
  if (code) return { shadow: code.checked, goal: code.goal };
  const goal = d.orgRoot && d.instanceRoot ? goalFor(d.orgRoot, d.instanceRoot, cell) : DEFAULT_GOAL;
  return { shadow: shownSoFar(d.journal, cell, step, goal), goal };
}

function summarize(d: ObserveDeps, entry: CellEntry, waiting: InboxItem[]): CellSummary {
  // The last event and its status is all a summary needs from history. Reading the whole log per cell is
  // what made the organism view take 1758 ms over a hundred thousand events.
  const events = d.journal.read({ cell: entry.name, limit: 1 });
  const seen = lastEventTs(events);
  const last = events[events.length - 1];
  const untaken = d.delivery.untaken(entry.name);
  return {
    name: entry.name,
    domain: entry.domain,
    ...(entry.workflow ? { workflow: entry.workflow } : {}),
    ...(entry.cell_version !== undefined ? { version: entry.cell_version } : {}),
    consumes: entry.consumes,
    produces: entry.produces,
    backlog: d.delivery.depth(entry.name),
    dead: d.delivery.deadCount(entry.name),
    ...(untaken ? { untaken: { type: untaken.type, key: untaken.idemKey, ms: d.nowMs - untaken.sinceMs } } : {}),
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
            const row = { step: st.name, executor: st.executor, ...(measured !== undefined ? { measured } : {}) };
            if (st.executor !== "ai" && st.executor !== "shadow") return row;
            const code = d.school && standingOf(d.school, entry.name, st.name);
            return { ...row, ...besideTheModel(d, entry.name, st.name, code), ...(code ? { code } : {}) };
          }),
        }
      : {}),
    ...(entry.ui !== undefined ? { ui: entry.ui } : {}),
  };
}

/**
 * Does it run in this deployment? A worker whose settings cannot be read stays in sight: its queue still grows, and its
 * own page says why. Without this, one secret in the settings of one worker closed the page with all of them.
 */
function runsHere(d: Pick<ObserveDeps, "isEnabled">, name: string): boolean {
  try {
    return d.isEnabled?.(name) ?? true;
  } catch {
    return true;
  }
}

/** Every cell the registry knows, with what it owes and what it spent. Read-only, computed, no state. */
export function organismView(d: ObserveDeps): OrganismView {
  const waiting = humanInbox(d.journal, inboxSince(d.nowMs, d.policy.inboxWindowDays));
  const shipped = d.registry.all();
  const running = shipped.filter((c) => runsHere(d, c.name));
  const cells = running.map((c) => summarize(d, c, waiting));
  const assumedUsd = d.budget.assumed?.();
  const dayLimitUsd = d.budget.dayLimit?.();
  return {
    cells,
    chains: chainsOf(cells),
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

const WEEK_MS = 7 * 24 * 3_600_000;

/** What the workers that are on here have done since then (view-report.ts). */
export function reportOf(d: Omit<ObserveDeps, "school"> & { school?: StandingDeps }, since: string): ReportView {
  const on = d.registry.all().filter((c) => runsHere(d, c.name));
  const { at: copied } = d.instanceRoot ? loadJson<{ at?: string }>(join(d.instanceRoot, "out", "copied.json"), {}) : {};
  return reportView(
    {
      ...{ journal: d.journal, delivery: d.delivery, budget: d.budget, nowMs: d.nowMs },
      workers: on.map((c) => ({ name: c.name, steps: (c.steps ?? []).filter((s) => s.executor === "ai" || s.executor === "shadow").map((s) => s.name) })),
      standing: (cell, step) => (d.school ? standingOf(d.school, cell, step) : undefined),
      receipts: d.instanceRoot ? readReceipts(d.instanceRoot, { since }) : [],
      ...(copied !== undefined ? { copied } : {}),
    },
    since,
  );
}

/** One cell by name — a status window. `found: false` rather than a throw: a page asks about typos. */
export function cellView(d: ObserveDeps, name: string, recent = 20): CellView {
  const nobody: CellView = { name, found: false, recent: [], stability: [], learning: [], waiting: [], runs: [] };
  if (!name) return nobody; // no name is no filter, and would show the runs of everybody
  const entry = d.registry.get(name);
  const events = d.journal.read({ cell: name, limit: recent });
  const waiting = humanInbox(d.journal, inboxSince(d.nowMs, d.policy.inboxWindowDays)).filter((i) => i.cell === name);
  // The page must open on a BROKEN deployment too — a secret in a config file makes the boot gate refuse the
  // cell, and the anatomy page is where a person would go to see why. So "is it enabled" may fail here,
  // and a failure reads as "not enabled", never as a page that will not draw.
  const enabled = ((): boolean => { try { return d.isEnabled ? d.isEnabled(name) : true; } catch { return false; } })();
  const anatomy = d.orgRoot ? cellAnatomy(d.orgRoot, d.instanceRoot ?? d.orgRoot, name, enabled) : undefined;
  const runs = d.instanceRoot ? readRunSummaries(join(d.instanceRoot, "runs", name)) : [];
  if (!entry && !events.length && !anatomy) return nobody;
  const steps = [...new Set(events.map((e) => e.step))];
  const learning = (anatomy && d.school ? anatomy.steps : []).flatMap(({ name: step }) => {
    const standing = standingOf(d.school!, name, step);
    return standing ? [{ step, ...standing }] : [];
  });
  return {
    name,
    found: true,
    ...(entry ? { summary: summarize(d, entry, waiting) } : {}),
    recent: events.map((e) => ({ ...e, price: priceText(e) })),
    stability: steps.map((step) => {
      const { window, minRuns } = d.policy.codability;
      const measured = measuredStability(d.journal, name, step, window, minRuns);
      return { step, ...(measured !== undefined ? { measured } : {}) };
    }),
    learning,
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

/** One step on its way to code, for whoever decides about it. */
export interface LearnedView {
  cell: string;
  step: string;
  standing?: CodeStanding;
  source?: string;
  version?: Learned["versions"][number];
  shadow: Shown;
  goal: Goal;
  /** once it answers, the model checks one answer in so many: at first, and when as many checks as the goal asks for have held */
  checks: { first: number; later: number };
}

/** Which step of which worker a step is about, from its `args`. */
function subject(step: StepDef, ctx: StepContext): { cell: string; step: string; [k: string]: unknown; blank?: string } {
  const missing = new Set<string>();
  const args = fillAll(step.args, ctx, missing) as Record<string, unknown>;
  return { ...args, cell: String(args.cell ?? ""), step: String(args.step ?? ""), ...(missing.size ? { blank: blank(step.name, [...missing], "was not done: it") } : {}) };
}

/** `code.keep` holds the exam and keeps what passes it, `code.switch` says who answers (executor "maintain"). */
export function makeCodeKeeper(school: SchoolDeps): StepFn {
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    const about = subject(step, ctx);
    if (about.blank !== undefined) return { needsHuman: about.blank };
    const { cell, step: name } = about;
    if (step.action === "code.keep") {
      const answers = [about.answers].flat().filter((a): a is string => typeof a === "string" && a.trim() !== "");
      // Codex does not say which model it asked; that it was no person is known all the same
      const wrote = school.journal.read({ cell: ctx.cell }).filter((e) => e.runId === ctx.runId && (e.model || e.provider)).at(-1);
      const by = wrote?.model || wrote?.provider;
      return { output: { cell, step: name, ...(await examine(school, cell, name, answers, { ...(by !== undefined ? { by } : {}), again: about.again === true })) } };
    }
    const state = String(about.state) as Learned["state"];
    if (!["trying", "on", "off"].includes(state)) throw new Error(`"${step.name}": the state is trying, on or off, and not ${JSON.stringify(about.state)}`);
    // the yes is for the version that was shown; "go on" and "never" are about the step
    const l = letAnswer(school, cell, name, { state, ...(state === "on" && typeof about.version === "number" ? { use: about.version } : {}) });
    return { output: { cell, step: name, state: l.state, version: l.use } };
  };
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
      case "learned":
      case "lesson": {
        const about = subject(step, ctx);
        if (about.blank !== undefined) return { needsHuman: about.blank };
        const { cell, step: name } = about;
        const school: SchoolDeps = { ...d.school!, now: deps.now };
        if (step.view === "lesson") return { output: await lessonFor(school, cell, name) };
        const l = learnedOf(school.instanceRoot, cell, name);
        const standing = standingOf(school, cell, name);
        const source = codeOf(school.instanceRoot, cell, name, l?.use ?? 0);
        const version = l?.versions.find((v) => v.n === l.use);
        return { output: { cell, step: name, ...(standing ? { standing } : {}), ...(source !== undefined ? { source } : {}), ...(version ? { version } : {}), ...besideTheModel({ ...d, ...school }, cell, name, standing), checks: checksIn(d.policy.codability.check, standing?.dear) } satisfies LearnedView };
      }
      case "inbox":
        return { output: inboxProjection(d) };
      case "organism":
        return { output: organismView(d) };
      case "leads":
        return { output: leadsView(d.recordsRoot) };
      case "report": {
        const { since } = fillAll(step.args ?? {}, ctx, new Set()) as { since?: string };
        const from = Date.parse(since ?? "");
        return { output: reportOf(d, Number.isFinite(from) ? new Date(from).toISOString() : new Date(d.nowMs - WEEK_MS).toISOString()) };
      }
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
