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
import { cellRootOf } from "./genomes.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BudgetPort, DeliveryPort, JournalPort, StepEvent } from "@stem-cell/medium";
import { OBSERVATION_VIEWS, loadManifest, type StepDef } from "./manifest.js";
import type { AnyRegistry, CellEntry } from "./registry.js";
import { humanInbox, measuredStability, runsInLastHour, type InboxItem } from "./projections.js";
import { readCodes, type Dtc } from "./diagnostics.js";
import { configLayers, loadLayeredConfig, looksLikeSecret, type Policy } from "./config.js";
import type { StepContext, StepFn, StepResult } from "./steps.js";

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
  stability?: { step: string; executor: string; measured?: number; shadow?: { judged: number; matched: number } }[];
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
    limitUsd: number;
    /** cartridges that shipped but are switched off in this deployment — counted, not listed */
    disabled: number;
  };
}

export interface CellView {
  name: string;
  found: boolean;
  summary?: CellSummary;
  /** the last events of this cell, newest last — the same lines every projection reads */
  recent: StepEvent[];
  /** measured stability per step, or undefined where there is not enough evidence yet */
  stability: { step: string; measured?: number }[];
  waiting: InboxItem[];
  /** what the cell is MADE OF — from its manifest and config, when the deps say where they are */
  anatomy?: CellAnatomy;
  /** the engine's run records for this cell, newest first */
  runs: RunSummary[];
}

export interface StepAnatomy {
  name: string;
  executor: string;
  module?: string;
  worker?: string;
  when?: string;
  view?: string;
  action?: string;
  prompt?: string;
  record?: string;
  shapeOnly?: boolean;
}
export interface CellAnatomy {
  domain: string;
  workflow: string;
  version?: string;
  consumes: string[];
  produces: string[];
  effects: string[];
  needs: string[];
  budget?: { maxUsdPerRun?: number; maxUsdPerHour?: number };
  health?: { env?: string[]; config?: string[]; paths?: string[]; commands?: string[] };
  ui?: { tab: string; icon?: string };
  serve?: { path: string; kind: string }[];
  steps: StepAnatomy[];
  /** the files under steps/ — the scripts and workers the steps name */
  files: string[];
  /** the four config layers merged, secrets redacted by key */
  config: Record<string, unknown>;
  /** which layers actually contributed */
  layers: { organism: boolean; cell: boolean; localOrganism: boolean; localCell: boolean };
  enabled: boolean;
}
export interface RunSummary {
  run: string;
  task: string;
  outcome: string;
  ts: string;
  costUsd?: number;
  durationMs?: number;
  /** the "steps:" line of the record, as written */
  steps?: string;
  evidence: number;
  mistakes: string[];
  file: string;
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
 *
 * Replays are excluded because a replay repeats the recording: it is the same evidence twice.
 */
function shadowWindow(d: ObserveDeps, cell: string, step: string): { judged: number; matched: number } {
  const { window } = d.policy.codability;
  const judged = d.journal
    .read({ cell, step, limit: window * 5 })
    .filter((e) => e.shadowMatched !== undefined && !e.replayed)
    .slice(-window);
  return { judged: judged.length, matched: judged.filter((e) => e.shadowMatched).length };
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
      limitUsd: d.budget.limit(),
    },
  };
}

/** One cell by name — a status window. `found: false` rather than a throw: a page asks about typos. */
/** Every value under a key that looks like a secret becomes "•••" — the shape stays, the value goes. */
export function redactConfig(value: unknown, trail: string[] = []): unknown {
  if (Array.isArray(value)) return value.map((v, i) => redactConfig(v, [...trail, String(i)]));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, looksLikeSecret(k) ? "•••" : redactConfig(v, [...trail, k])]));
  }
  return value;
}

function listFiles(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    if (e.isDirectory()) out.push(...listFiles(join(dir, e.name), `${prefix}${e.name}/`));
    else out.push(`${prefix}${e.name}`);
  }
  return out.sort();
}

/** What a cell is made of, read from its manifest and its four config layers. Undefined when the genome is not there. */
export function cellAnatomy(orgRoot: string, instanceRoot: string, name: string, enabled: boolean): CellAnatomy | undefined {
  const cellRoot = cellRootOf(orgRoot, instanceRoot, name);
  const manifestPath = join(cellRoot, "cell.toml");
  if (!existsSync(manifestPath)) return undefined;
  const m = loadManifest(manifestPath);
  const layers = configLayers(orgRoot, cellRoot, name, instanceRoot);
  // refuseSecrets:false — a secret in a config file is a defect the boot gate reports; the anatomy page must still
  // open on a broken deployment, and it redacts by key before anything is shown
  const config = loadLayeredConfig<Record<string, unknown>>(orgRoot, cellRoot, {}, { cellName: name, instanceRoot, refuseSecrets: false });
  return {
    domain: m.domain,
    workflow: m.workflow,
    ...(m.cell_version ? { version: m.cell_version } : {}),
    consumes: m.consumes,
    produces: m.produces,
    effects: [...m.effects],
    needs: [...m.needs],
    ...(m.budget ? { budget: { ...(m.budget.max_usd_per_run !== undefined ? { maxUsdPerRun: m.budget.max_usd_per_run } : {}), ...(m.budget.max_usd_per_hour !== undefined ? { maxUsdPerHour: m.budget.max_usd_per_hour } : {}) } } : {}),
    ...(m.health ? { health: { ...(m.health.env ? { env: m.health.env } : {}), ...(m.health.config ? { config: m.health.config } : {}), ...(m.health.paths ? { paths: m.health.paths } : {}), ...(m.health.commands ? { commands: m.health.commands } : {}) } } : {}),
    ...(m.ui ? { ui: { tab: m.ui.tab, ...(m.ui.icon ? { icon: m.ui.icon } : {}) } } : {}),
    ...(m.serve ? { serve: m.serve.routes.map((r) => ({ path: r.path, kind: r.kind })) } : {}),
    steps: m.steps.map((st) => ({
      name: st.name,
      executor: st.executor,
      ...(st.module ? { module: st.module } : {}),
      ...(st.worker ? { worker: st.worker } : {}),
      ...(st.when ? { when: st.when } : {}),
      ...(st.view ? { view: st.view } : {}),
      ...(st.action ? { action: st.action } : {}),
      ...(st.prompt ? { prompt: st.prompt } : {}),
      ...(st.record ? { record: st.record } : {}),
      ...(st.shape_only ? { shapeOnly: true } : {}),
    })),
    files: listFiles(join(cellRoot, "steps")),
    config: redactConfig(config) as Record<string, unknown>,
    layers: { organism: layers.organism.present, cell: layers.cell.present, localOrganism: layers.localOrganism.present, localCell: layers.localCell.present },
    enabled,
  };
}

/** The engine's run records for one cell, newest first, parsed from the one format records.ts writes. */
export function readRunSummaries(runsDir: string, limit = 30): RunSummary[] {
  if (!existsSync(runsDir)) return [];
  const files = readdirSync(runsDir).filter((f) => f.endsWith(".md")).sort().reverse().slice(0, limit);
  const out: RunSummary[] = [];
  for (const f of files) {
    const text = readFileSync(join(runsDir, f), "utf8");
    const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const field = (k: string): string | undefined => new RegExp(`^${k}: (.*)$`, "m").exec(fm)?.[1]?.trim();
    const unq = (v: string | undefined): string => { if (v === undefined) return ""; try { return typeof JSON.parse(v) === "string" ? (JSON.parse(v) as string) : v; } catch { return v; } };
    const list = (v: string | undefined): string[] => { if (!v) return []; try { const a = JSON.parse(v) as unknown; return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };
    const cost = field("cost_usd"); const dur = field("duration_ms");
    const steps = /^steps: (.*)$/m.exec(text)?.[1]?.trim();
    out.push({
      run: unq(field("run")) || f.replace(/\.md$/, ""),
      task: unq(field("task")),
      outcome: field("outcome") ?? "unknown",
      ts: unq(field("ts")),
      ...(cost !== undefined && cost !== "" ? { costUsd: Number(cost) } : {}),
      ...(dur !== undefined && dur !== "" ? { durationMs: Number(dur) } : {}),
      ...(steps ? { steps } : {}),
      evidence: (text.match(/^- \S+$/gm) ?? []).length,
      mistakes: list(field("mistakes")),
      file: join(runsDir, f),
    });
  }
  return out;
}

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
    recent: events,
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

// ── the leads view: every listing that was judged, what was written for it, when ─────────────────────

export interface LeadRow {
  id: string;
  source?: string;
  title?: string;
  url?: string;
  fit: "keep" | "drop";
  why?: string;
  pay?: string;
  role?: string;
  judgedAt: string;
  /** what lead-letter drafted for it, if anything */
  letter?: { subject: string; text?: string; file?: string; at: string };
  /** why a draft was refused by its verifier, if it was */
  rejected?: string[];
}

export interface LeadsView {
  listings: LeadRow[];
  counts: { judged: number; keep: number; drop: number; drafted: number; rejected: number };
  /** ISO of the newest triage record, or undefined when nothing was judged here yet */
  latestJudgedAt?: string;
}

interface StepRecord<T> { runId: string; cell: string; step: string; at: string; output: T }

/** The engine's records for one step, oldest first, at most `limit` newest files. Missing dir = nothing yet. */
export function readStepRecords<T = unknown>(root: string | undefined, cell: string, step: string, limit = 200): StepRecord<T>[] {
  if (!root) return [];
  const dir = join(root, cell, "records", step);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().slice(-limit);
  const out: StepRecord<T>[] = [];
  for (const f of files) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as StepRecord<T>);
    } catch {
      // a half-written record is not evidence; the next render sees the finished one
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

interface JudgedRecord {
  sent?: { id: string; title?: string; url?: string; source?: string }[];
  keep?: { id: string; why?: string; pay?: string; role?: string; url?: string; title?: string; source?: string }[];
  drop?: { id: string; why?: string; pay?: string; role?: string }[];
}
interface LetterRecord {
  drafted?: { id: string; subject: string; url?: string; title?: string; file?: string; letter?: string }[];
  rejected?: { id: string; problems: string[] }[];
}

/**
 * Every listing the rails judged, newest first, with the letter that was drafted for it. Built from the
 * engine's step records of `lead-triage/verify` and `lead-letter/verify` and nothing else: a later record
 * about the same listing wins, so a re-judged listing shows its latest verdict.
 */
export function leadsView(d: ObserveDeps): LeadsView {
  const rows = new Map<string, LeadRow>();
  let latest: string | undefined;
  for (const r of readStepRecords<JudgedRecord>(d.recordsRoot, "lead-triage", "verify")) {
    const o = r.output ?? {};
    latest = r.at;
    const meta = new Map((o.sent ?? []).map((s) => [s.id, s]));
    const put = (id: string, fit: "keep" | "drop", v: { why?: string; pay?: string; role?: string; source?: string; title?: string; url?: string }) => {
      const m = meta.get(id);
      const row: LeadRow = { id, fit, judgedAt: r.at };
      const source = v.source ?? m?.source;
      const title = v.title ?? m?.title;
      const url = v.url ?? m?.url;
      if (source) row.source = source;
      if (title) row.title = title;
      if (url) row.url = url;
      if (v.why) row.why = v.why;
      if (v.pay) row.pay = v.pay;
      if (v.role) row.role = v.role;
      rows.set(id, row);
    };
    for (const k of o.keep ?? []) put(k.id, "keep", k);
    for (const x of o.drop ?? []) put(x.id, "drop", x);
  }
  let drafted = 0;
  let rejected = 0;
  for (const r of readStepRecords<LetterRecord>(d.recordsRoot, "lead-letter", "verify")) {
    const o = r.output ?? {};
    for (const l of o.drafted ?? []) {
      const row = rows.get(l.id);
      if (!row) continue;
      row.letter = { subject: l.subject, at: r.at, ...(l.letter ? { text: l.letter } : {}), ...(l.file ? { file: l.file } : {}) };
      delete row.rejected;
    }
    for (const x of o.rejected ?? []) {
      const row = rows.get(x.id);
      if (row && !row.letter) row.rejected = x.problems;
    }
  }
  const listings = [...rows.values()].sort((a, b) => (a.judgedAt < b.judgedAt ? 1 : a.judgedAt > b.judgedAt ? -1 : a.id.localeCompare(b.id)));
  for (const l of listings) {
    if (l.letter) drafted++;
    else if (l.rejected) rejected++;
  }
  return {
    listings,
    counts: { judged: listings.length, keep: listings.filter((l) => l.fit === "keep").length, drop: listings.filter((l) => l.fit === "drop").length, drafted, rejected },
    ...(latest ? { latestJudgedAt: latest } : {}),
  };
}

/** Everything waiting for a person, and which cells are waiting. */
export function inboxProjection(d: ObserveDeps): InboxProjection {
  const open = humanInbox(d.journal, inboxSince(d.nowMs, d.policy.inboxWindowDays));
  return { open, cells: [...new Set(open.map((i) => i.cell))].sort() };
}

// ── the runs view: every run of every cell, newest first ─────────────────────────────────────────────

export type RunStatus = "ok" | "needs_human" | "failed";

export interface RunStep {
  step: string;
  executor: string;
  ms: number;
  status: NonNullable<StepEvent["status"]>;
  ts: string;
  costUsd?: number;
  note?: string;
  shadowMatched?: boolean;
  replayed?: boolean;
}

export interface RunRow {
  runId: string;
  cell: string;
  /** when its first step was written */
  startedAt: string;
  ms: number;
  costUsd: number;
  status: RunStatus;
  steps: RunStep[];
}

export interface RunsView {
  runs: RunRow[];
  totals: { runs: number; ok: number; needsHuman: number; failed: number; costUsd: number };
  /** the cells that have runs in what was read, for the page's filter */
  cells: string[];
  /** page renders and views in what was read — hidden unless `pages`, counted so the page can say so */
  pageRuns: number;
}

export interface RunsQuery {
  cell?: string;
  status?: RunStatus;
  /** runs, not steps */
  limit?: number;
  /**
   * Page renders and page views are runs too (`serve:…`, `view:…` — serve.ts names them so). Every open
   * tab writes one, so on a live machine they bury the work. Hidden unless asked for; `pages` counts them.
   */
  pages?: boolean;
}

/** A run that only drew a page or recorded a page view — serve.ts gives them these prefixes. */
export const isPageRun = (runId: string): boolean => runId.startsWith("serve:") || runId.startsWith("view:");

/** How many journal events one page reads. A run is a handful of steps, so this is a few hundred runs. */
const RUNS_READ_LIMIT = 2000;
const WORST: Record<RunStatus, number> = { ok: 0, needs_human: 1, failed: 2 };
const cents = (n: number): number => Math.round(n * 1e6) / 1e6;

/**
 * The journal, grouped by run. Read-only, and the one place that adds a run up: a page that summed
 * costs itself would be a second ledger that can disagree with the first (invariant 7).
 *
 * A run's status is its worst step. A SKIPPED step never ran, so it counts as nothing at all — calling a
 * run "failed" because its model step had no work would invent trouble that did not happen.
 */
export function runsView(journal: JournalPort, q: RunsQuery): RunsView {
  const events = journal.read({ ...(q.cell ? { cell: q.cell } : {}), limit: RUNS_READ_LIMIT });
  const byRun = new Map<string, RunRow>();
  for (const e of events) {
    let row = byRun.get(e.runId);
    if (!row) {
      row = { runId: e.runId, cell: e.cell, startedAt: e.ts, ms: 0, costUsd: 0, status: "ok", steps: [] };
      byRun.set(e.runId, row);
    }
    const status = e.status ?? "ok";
    row.steps.push({
      step: e.step,
      executor: e.executor,
      ms: e.ms,
      status,
      ts: e.ts,
      ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}),
      ...(e.note !== undefined ? { note: e.note } : {}),
      ...(e.shadowMatched !== undefined ? { shadowMatched: e.shadowMatched } : {}),
      ...(e.replayed !== undefined ? { replayed: e.replayed } : {}),
    });
    row.ms += e.ms;
    row.costUsd = cents(row.costUsd + (e.costUsd ?? 0));
    if (status !== "skipped" && WORST[status] > WORST[row.status]) row.status = status;
    if (e.ts < row.startedAt) row.startedAt = e.ts;
  }
  let runs = [...byRun.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  const pageRuns = runs.filter((r) => isPageRun(r.runId)).length;
  if (!q.pages) runs = runs.filter((r) => !isPageRun(r.runId));
  const cells = [...new Set(runs.map((r) => r.cell))].sort();
  if (q.status) runs = runs.filter((r) => r.status === q.status);
  if (q.limit !== undefined) runs = runs.slice(0, Math.max(0, q.limit));
  return {
    runs,
    totals: {
      runs: runs.length,
      ok: runs.filter((r) => r.status === "ok").length,
      needsHuman: runs.filter((r) => r.status === "needs_human").length,
      failed: runs.filter((r) => r.status === "failed").length,
      costUsd: cents(runs.reduce((sum, r) => sum + r.costUsd, 0)),
    },
    cells,
    pageRuns,
  };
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
        return { output: leadsView(d) };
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
