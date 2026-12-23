// The owner's report in facts: what the workers did since a given day, what that took, what it saved, and what stands.
//
// WHY (2026-12-23). A reader of a job board had stopped at the same line every hour from 25 November to 22 December. All
// of it was in the journal and on a page, and nobody looks at a page that has been fine for months. So the facts go to
// the owner (genome/owner-report), and this is where they are counted. The words are the worker's.
import type { BudgetPort, DeliveryPort, JournalPort, StepEvent } from "@stem-cell/medium";
import type { CodeStanding } from "./lesson.js";
import { ENGINE_STEPS, NOT_WORKERS, humanInbox } from "./projections.js";
import type { ActionReceipt } from "./receipt.js";
import { runLines } from "./run-line.js";
import { addSpend, priceText, type TotalSpend } from "./spend.js";
import { isPageRun } from "./view-runs.js";

export interface WorkerReport {
  cell: string;
  runs: number;
  /** the runs that announced something; the others looked and found nothing to do. Absent where no run has a line (run-line.ts) */
  gave?: number;
  spend: TotalSpend;
  price: string;
}

/** A step that does not end well, whatever comes: a source that has changed, a password that is wrong. */
export interface TroubleReport {
  cell: string;
  step: string;
  status: "failed" | "needs_human";
  note?: string;
  times: number;
  /** since the last time it went well, which may be long before this report begins */
  since: string;
  /** when it went well again. Absent: it stands */
  until?: string;
}

/** What a worker gave to a person, one task at a time, and nobody has done since. */
export interface HandedReport {
  cell: string;
  step: string;
  note?: string;
  times: number;
  since: string;
}

/** A model's answers that code gave for nothing. */
export interface SavedReport {
  cell: string;
  step: string;
  answers: number;
  /** what the model used to take for that many; absent when a subscription paid */
  usd?: number;
}

/** What has left this machine, by kind, from the receipts. What went to the owner has none. */
export interface DeedReport {
  what: string;
  times: number;
  /** how many of them a person had said yes to */
  allowed: number;
}

export interface ReportView {
  since: string;
  until: string;
  workers: WorkerReport[];
  deeds: DeedReport[];
  spend: TotalSpend;
  price: string;
  /** questions that a model has answered */
  asked: number;
  budget: { spentUsd: number; limitUsd: number };
  saved: SavedReport[];
  trouble: TroubleReport[];
  handed: HandedReport[];
  /** messages that wait for money or for the model now, and those of this period that were given up */
  queue: { cell: string; waiting: number; dead: number }[];
  code: (CodeStanding & { cell: string; step: string })[];
  /** when the last copy of this instance was made */
  copied?: string;
}

export interface ReportDeps {
  journal: JournalPort;
  delivery: Pick<DeliveryPort, "waiting" | "deadCount">;
  budget: Pick<BudgetPort, "spent" | "limit">;
  nowMs: number;
  /** the workers that are on here, with the steps that ask a model */
  workers: { name: string; steps: string[] }[];
  standing: (cell: string, step: string) => CodeStanding | undefined;
  receipts: Pick<ActionReceipt, "deed" | "approved">[];
  copied?: string;
}

/** How far back a trouble is followed. A step that runs every five minutes has as many events in two weeks. */
const LOOK_BACK = 5000;
/** What failed for less than this is weather: a network that was away for some minutes. */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The last answers of the model that a price is taken from. */
const PRICED = 200;

const isWell = (e: StepEvent): boolean => (e.status ?? "ok") === "ok";
const isTrouble = (e: StepEvent): boolean => e.status === "failed" || e.status === "needs_human";
const isFresh = (e: StepEvent): boolean => isWell(e) && !e.replayed && !e.resumed;
const askedModel = (e: StepEvent): boolean => isFresh(e) && (e.executor === "ai" || e.executor === "shadow" || e.unsure === true);
const answeredByCode = (e: StepEvent): boolean => isFresh(e) && e.executor === "code" && Boolean(e.learned) && !e.unsure;

/** The same words about another task are the same thing to say. */
const gist = (note = ""): string => note.replace(/\d+/g, "#");

/**
 * What stood in one step for at least a day, and what stands there now. Weather is left out, and so is a single task that
 * a person has to decide about: a source that is broken says the same words every time.
 */
function troubleOf(events: StepEvent[], since: string, nowMs: number): TroubleReport[] {
  const out: TroubleReport[] = [];
  let bad: StepEvent[] = [];
  const over = (well?: StepEvent): void => {
    const [first, last, times] = [bad[0], bad.at(-1), bad.length];
    const same = bad.filter((e) => gist(e.note) === gist(last?.note)).length;
    bad = [];
    if (!first || !last || last.ts < since) return;
    const lasted = (well ? Date.parse(well.ts) : nowMs) - Date.parse(first.ts);
    if (last.status === "failed" ? lasted < HOUR : same < 2 || same * 2 < times) return;
    if (well && (lasted < DAY || times < 2)) return;
    out.push({ cell: first.cell, step: first.step, status: last.status as TroubleReport["status"], ...(last.note !== undefined ? { note: last.note } : {}), times, since: first.ts, ...(well ? { until: well.ts } : {}) });
  };
  for (const e of events) {
    if (isTrouble(e)) bad.push(e);
    else if (isWell(e)) over(e);
  }
  over();
  return out;
}

function handedOver(d: ReportDeps, since: string, trouble: TroubleReport[]): HandedReport[] {
  const out = new Map<string, HandedReport>();
  // newest first, so the words are those of the last one, and the time is that of the first
  for (const { cell, step, ts, note } of humanInbox(d.journal, since)) {
    if (trouble.some((t) => t.cell === cell && t.step === step && ts >= t.since && ts <= (t.until ?? ts))) continue;
    const key = `${cell}/${step} ${gist(note)}`;
    const h = out.get(key) ?? { cell, step, ...(note !== undefined ? { note } : {}), times: 0, since: ts };
    out.set(key, { ...h, times: h.times + 1, since: ts });
  }
  return [...out.values()];
}

export function reportView(d: ReportDeps, since: string): ReportView {
  const mine = d.journal.read({ since }).filter((e) => !NOT_WORKERS.has(e.cell) && !ENGINE_STEPS.has(e.step) && !isPageRun(e.runId));
  const lines = runLines(d.journal, { since });

  const workers = new Map<string, WorkerReport & { ids: Set<string> }>();
  const at = (cell: string) => {
    const w = workers.get(cell) ?? { cell, runs: 0, ...(lines.length ? { gave: 0 } : {}), spend: { costUsd: 0 }, price: "", ids: new Set<string>() };
    workers.set(cell, w);
    return w;
  };
  for (const e of mine) {
    const w = at(e.cell);
    w.ids.add(e.runId);
    w.spend = addSpend(w.spend, e);
  }
  for (const r of lines) if (r.emitted.length && workers.has(r.cell)) at(r.cell).gave! += 1;

  const saved = new Map<string, SavedReport>();
  for (const e of mine.filter(answeredByCode)) {
    const key = `${e.cell}/${e.step}`;
    const s = saved.get(key) ?? { cell: e.cell, step: e.step, answers: 0 };
    s.answers++;
    saved.set(key, s);
  }
  for (const s of saved.values()) {
    const paid = d.journal.read({ cell: s.cell, step: s.step, limit: LOOK_BACK }).filter((e) => askedModel(e) && e.costUsd).slice(-PRICED);
    if (paid.length) s.usd = (s.answers * paid.reduce((sum, e) => sum + e.costUsd!, 0)) / paid.length;
  }

  const ill = new Map(mine.filter(isTrouble).map((e) => [`${e.cell}/${e.step}`, { cell: e.cell, step: e.step }]));
  const trouble = [...ill.values()].flatMap((s) => troubleOf(d.journal.read({ ...s, limit: LOOK_BACK }), since, d.nowMs));
  const deeds = new Map<string, DeedReport>();
  for (const { deed, approved } of d.receipts) {
    const { what, times, allowed } = deeds.get(deed.what) ?? { what: deed.what, times: 0, allowed: 0 };
    deeds.set(what, { what, times: times + (deed.n ?? 1), allowed: allowed + (approved && "by" in approved ? 1 : 0) });
  }
  const spend = [...workers.values()].reduce<TotalSpend>((sum, w) => addSpend(sum, w.spend), { costUsd: 0 });
  return {
    since,
    until: new Date(d.nowMs).toISOString(),
    workers: [...workers.values()].map(({ ids, ...w }) => ({ ...w, runs: ids.size, price: priceText(w.spend) })).sort((a, b) => b.spend.costUsd - a.spend.costUsd || (b.gave ?? 0) - (a.gave ?? 0) || b.runs - a.runs),
    deeds: [...deeds.values()].sort((a, b) => b.times - a.times),
    spend,
    price: priceText(spend),
    asked: mine.filter(askedModel).length,
    budget: { spentUsd: d.budget.spent(), limitUsd: d.budget.limit() },
    saved: [...saved.values()],
    trouble,
    handed: handedOver(d, since, trouble),
    queue: d.workers.map(({ name }) => ({ cell: name, waiting: d.delivery.waiting(name).count, dead: d.delivery.deadCount(name, Date.parse(since)) })).filter((q) => q.waiting || q.dead),
    code: d.workers.flatMap(({ name, steps }) =>
      steps.flatMap((step) => {
        const s = d.standing(name, step);
        return s?.state ? [{ cell: name, step, ...s }] : [];
      }),
    ),
    ...(d.copied !== undefined ? { copied: d.copied } : {}),
  };
}
