// The sweep — signals in, verdicts out, and nothing done about any of them.
//
// The nurse only issues verdicts (decided 2026-08-01). She never heals, never forges, never restarts
// anything: the smith is the one thing that touches the genome. That division is why every type she
// produces is a FACT — `complexity_exceeded`, not `differentiation_requested`. A cell that names an
// action it does not perform will one day be believed, and then somebody will build on the promise.
//
// One thing came over from v2 unchanged because it encodes a bug that cost real hours: the episode LAW in advise.ts — a
// verdict fires ONCE per episode, an unknown measurement leaves the latch alone, and a cleared condition drops it so a
// recurrence can speak again. v1 had two hand-copied versions of that loop whose asymmetry hid two bugs.
//
// What changed: the signals arrive as data. v2's nurse read the event log, the spool and each cell's
// budget ledger by path; here `look` and `codes` are declared observations and layer 2 computes them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { advise, type Advisory, type CheckResult } from "./advise.js";
import { initialRecord, judge, type CellRecord, type JudgeSettings, type Transition } from "./judge.js";
import { writeJsonAtomic } from "./json-file.js";
import { promotionReady, timeToWrite, type CodeStanding, type Goal, type RewriteSettings, type ShadowEvidence } from "./maturation.js";

export interface NurseSettings extends JudgeSettings {
  /** steps.length above this → a complexity verdict; undefined = the check is off */
  complexityMax?: number;
  /** measured stability at or above this on an ai step → a codability verdict; undefined = off */
  codifiabilityMin?: number;
  /**
   * Say `codable` of a step whose answers do not change, though no code has ever been compared with them. It
   * is the weaker signal, and the advisory says so out loud. Without this the goal of the worker decides.
   */
  onStabilityAlone?: boolean;
  /** when the code of a step is due to be written; undefined = the check is off */
  rewrite?: RewriteSettings;
}

export interface NurseState {
  sweep: number;
  cells: Record<string, CellRecord>;
}

export interface SweepRow {
  cell: string;
  status: string;
  depth: number;
  dead: number;
  /** the message that lies there, when that is what is wrong */
  untaken?: OrganismSummary["untaken"];
  transition?: Transition;
  advisories: Advisory[];
}

/** What she may say, and every one of it is an observation. */
export const VERDICT_TYPES = {
  unhealthy: "task.ops.cell_unhealthy",
  recovered: "task.ops.cell_recovered",
  complexity: "task.ops.complexity_exceeded",
  codable: "task.ops.step_codifiable",
  gathered: "task.ops.answers_gathered",
  diagnostic: "task.ops.diagnostic_alert",
  wiring: "task.ops.wiring_broken",
} as const;

const statePath = (ctx: StepContext): string => join(ctx.paths.cellOut, "sweeps.json");

export function readState(path: string): NurseState {
  if (!existsSync(path)) return { sweep: 0, cells: {} };
  try {
    return JSON.parse(readFileSync(path, "utf8")) as NurseState;
  } catch {
    // A corrupt state file is a fresh baseline, not a dead nurse. The cost is one quiet sweep: the
    // first one after a reset never alerts, because a first observation is a baseline and not a change.
    return { sweep: 0, cells: {} };
  }
}

interface OrganismSummary {
  name: string;
  backlog: number;
  dead: number;
  untaken?: { type: string; key: string; ms: number };
  complexity?: number;
  /** the wire this cell is on — what it waits for and what it announces */
  consumes?: string[];
  produces?: string[];
  stability?: { step: string; executor: string; measured?: number; shadow?: ShadowEvidence & { since?: string }; goal?: Goal; code?: CodeStanding }[];
}

/**
 * Which cells wait for a type nobody in this organism announces — a FACT, computed from the manifests.
 *
 * It is no longer a verdict, and that is a rule about what a cell IS (Romans, 2026-08-19): **a cell's job
 * is to produce its artifacts and announce its event; nothing beyond that is its concern.** Who listens,
 * and whether anybody brings it work, is the organism's business — so a cell nobody feeds is not broken,
 * it is idle, and idle is a legitimate state. The symmetric case was settled the same way on 2026-08-02:
 * announcing a type nobody consumes is normal too.
 *
 * The fact stays visible where facts live — the wiring map (`npm run graph`) and this cell's own run record
 * (`waitsForNobody`) — and stops arriving as a decision with an owner and a deadline. A nurse who asks a person to sign for a cell
 * sitting quietly is a nurse people stop reading.
 */
export function danglingConsumes(cells: OrganismSummary[], announcedElsewhere: string[] = []): { cell: string; type: string }[] {
  // Two sources sit outside `cells` and both are real announcements. A scheduled occasion comes from
  // config/schedule.json and from no cell at all — judge the wiring from manifests alone and every
  // scheduled cell reads as broken, starting with the nurse, who waits for `task.ops.sweep_due`. And
  // the nurse's own produces[] are missing because she is filtered out of the list she sweeps.
  const announced = new Set([...cells.flatMap((c) => c.produces ?? []), ...announcedElsewhere]);
  return cells.flatMap((c) => (c.consumes ?? []).filter((t) => !announced.has(t)).map((t) => ({ cell: c.name, type: t })));
}

/** Pure: the whole verdict pass, so a test needs neither a disk nor a clock. */
export function sweepOnce(
  state: NurseState,
  cells: OrganismSummary[],
  dtcs: { cell: string; code: string; step: string; count: number; signature: string; state: string }[],
  settings: NurseSettings,
  nowMs: number,
  /** the pool is organism-wide: when it is spent, every cell is in anabiosis, not just one */
  poolExhausted = false,
): { rows: SweepRow[]; nextState: NurseState } {
  const sweepIdx = state.sweep + 1;
  // A latch speaks once. What is said while nobody listens would be used up on the day somebody does.
  const listens = (type: string): boolean => cells.some((c) => c.consumes?.includes(type));
  const [somebodyWrites, somebodyDecides] = [listens(VERDICT_TYPES.gathered), listens(VERDICT_TYPES.codable)];
  // What waits there already is about the same answers, and a second try on them brings nothing but a mark against the step.
  const writes = cells.some((c) => c.consumes?.includes(VERDICT_TYPES.gathered) && c.backlog > 0);
  const rows: SweepRow[] = [];
  const records: Record<string, CellRecord> = { ...state.cells };

  for (const c of cells) {
    const obs = {
      depth: c.backlog,
      dead: c.dead,
      ...(c.untaken ? { untakenMs: c.untaken.ms } : {}),
      ...(poolExhausted ? { budget: { spent: 1, limit: 1 } } : {}),
    };
    const { next, transition } = judge(records[c.name] ?? initialRecord(), obs, sweepIdx, settings);

    const checks: CheckResult[] = [];
    if (settings.complexityMax !== undefined) {
      checks.push({
        latchKey: "complexity",
        envType: VERDICT_TYPES.complexity,
        // a cell whose workflow we could not read is UNKNOWN, never zero
        value: c.complexity,
        condition: (v) => v > settings.complexityMax!,
        payload: { cell: c.name, complexity: c.complexity, complexity_max: settings.complexityMax },
        detail: `complexity-check: ${c.complexity} > complexity_max=${settings.complexityMax} — a candidate for a cut into atomic cells`,
      });
    }
    if (settings.rewrite && somebodyWrites) {
      for (const { step, code } of c.stability ?? []) {
        if (!code) continue; // it never will be code
        const why = timeToWrite(code, settings.rewrite);
        checks.push({
          // once for each try, and once more when as many answers have come again and nobody has tried: that one was lost
          latchKey: `gathered:${step}:${code.tried ?? "never"}:${Math.floor(code.runs / code.goal.every)}`,
          envType: VERDICT_TYPES.gathered,
          value: writes ? undefined : why ? 1 : 0,
          condition: (v) => v === 1,
          payload: { cell: c.name, step, ...code },
          detail: `code-check: ${why ?? ""}`,
        });
      }
    }
    if (settings.codifiabilityMin !== undefined) {
      for (const st of c.stability ?? []) {
        if (st.executor !== "ai" && st.executor !== "shadow") continue; // only a step the model answers can become code
        if (st.code?.state === "off" || (st.code?.state === "on" && !st.code.back)) continue; // somebody has decided
        // A new version has everything to prove, whatever was said about the one before. So has one that lost its place,
        // and one that its owner has told to go on learning: they are counted anew, and that is an episode of its own.
        const latchKey = `codable:${st.step}${st.code?.version || somebodyDecides ? `:${st.code?.version ?? 0}:${st.shadow?.since ?? ""}${somebodyDecides ? ":told" : ""}` : ""}`;
        const about = { cell: c.name, step: st.step, ...(st.measured !== undefined ? { codifiability: st.measured } : {}), codifiability_min: settings.codifiabilityMin };
        // Two different strengths of evidence, and which one spoke is the point. STABILITY says the
        // step keeps giving the same answer — a candidate. A full SHADOW sample says somebody's code
        // reproduced it — a licence. It decides alone: a merely-stable step stays quiet instead of being
        // announced as ready, and a step whose answers differ because its questions do is announced when
        // its draft agrees.
        if (!settings.onStabilityAlone) {
          if (!st.goal) continue; // an engine that does not say what is enough
          const promotion = promotionReady(st.shadow, st.goal);
          const notSure = st.shadow?.unsure ? `; it was not sure ${st.shadow.unsure} time(s), and there the model would still be asked` : "";
          checks.push({
            latchKey,
            envType: VERDICT_TYPES.codable,
            value: promotion.judged < st.goal.sample ? undefined : Number(promotion.ready), // started is not in yet, and unknown is not a verdict
            condition: (v) => v === 1,
            payload: { ...about, version: st.code?.version ?? 0, goal: st.goal.goal, sample: st.goal.sample, shadow_judged: promotion.judged, shadow_matched: promotion.matched, shadow_unsure: st.shadow?.unsure ?? 0 },
            detail: `code-check: a code path for step "${st.step}" reproduced it ${promotion.matched}/${promotion.judged} times, and the goal is ${st.goal.goal}%${notSure} — a candidate WITH evidence`,
          });
          continue;
        }
        checks.push({
          latchKey,
          envType: VERDICT_TYPES.codable,
          value: st.measured, // undefined below the minimum run count — insufficient evidence is not a verdict
          condition: (v) => v >= settings.codifiabilityMin!,
          payload: about,
          detail: `code-check: step "${st.step}" is stable at ${st.measured} ≥ ${settings.codifiabilityMin} and still ai — a candidate on STABILITY ALONE, never shadowed, so this is not proof`,
        });
      }
    }
    // No wiring verdict is raised here (2026-08-19): a cell waiting for work nobody sends is idle, not
    // faulty, and idleness does not need a person's signature. The step below records it as a fact.
    // Latches left by the old verdict are cleared once, so an organism upgraded from an older release
    // stops repeating a question that is no longer asked.
    for (const key of Object.keys(next.commands)) {
      if (key.startsWith("wiring:") && next.commands[key]) {
        checks.push({ latchKey: key, envType: VERDICT_TYPES.wiring, value: 0, condition: () => false, payload: {}, detail: "" });
      }
    }
    // Diagnostics are always on: a trouble code is a genome invariant, not a tunable threshold.
    const mine = dtcs.filter((d) => d.cell === c.name);
    const seen = new Set<string>();
    for (const d of mine) {
      const latchKey = `dtc:${d.step}:${d.code}`;
      seen.add(latchKey);
      checks.push({
        latchKey,
        envType: VERDICT_TYPES.diagnostic,
        value: d.count,
        condition: () => true, // presence IS the condition — the caller passed the standing set
        payload: { cell: c.name, code: d.code, step: d.step, count: d.count, signature: d.signature },
        detail: `diagnostic: ${d.code} on step "${d.step}" ×${d.count} (${d.state})`,
      });
    }
    // a code that has since cleared drops its latch, so a later recurrence can speak again
    for (const key of Object.keys(next.commands)) {
      if (key.startsWith("dtc:") && next.commands[key] && !seen.has(key)) {
        checks.push({ latchKey: key, envType: VERDICT_TYPES.diagnostic, value: 0, condition: () => false, payload: {}, detail: "" });
      }
    }

    // the latches of older tries and older versions are never asked again
    const asked = new Set(checks.map((x) => x.latchKey));
    for (const key of Object.keys(next.commands)) if (/^(gathered|codable):.+:/.test(key) && !asked.has(key)) delete next.commands[key];

    const advisories = advise(next.commands, checks);
    records[c.name] = next;
    rows.push({ cell: c.name, status: next.status, depth: c.backlog, dead: c.dead, ...(next.status === "stalled" ? { untaken: c.untaken } : {}), ...(transition ? { transition } : {}), advisories });
  }

  return { rows, nextState: { sweep: sweepIdx, cells: records } };
}

/** Everything a sweep decided, as envelopes. Layer 2 sends them; nothing here names a recipient. */
export function emissionsFor(rows: SweepRow[]): { type: string; payload: Record<string, unknown>; idempotency_key: string }[] {
  const emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[] = [];
  for (const r of rows) {
    if (r.transition) {
      const recovered = r.transition.severity === "recovered";
      emit.push({
        type: recovered ? VERDICT_TYPES.recovered : VERDICT_TYPES.unhealthy,
        payload: { cell: r.cell, from: r.transition.from, to: r.transition.to, flapping: r.transition.flapping, depth: r.depth, dead: r.dead, ...(r.untaken ? { untaken: r.untaken } : {}) },
        // one envelope per transition of this cell, not per sweep: the identity of the news is the change
        idempotency_key: `${recovered ? "recovered" : "unhealthy"}:${r.cell}:${r.transition.from}→${r.transition.to}:${Date.now()}`,
      });
    }
    for (const a of r.advisories) {
      emit.push({
        type: a.envType,
        payload: { ...a.payload, detail: a.detail },
        // once per episode is the latch's job; this key just keeps a redelivery from doubling it
        idempotency_key: `${a.envType}:${r.cell}:${a.latchKey}:${Date.now()}`,
      });
    }
  }
  return emit;
}

export default async function sweep(ctx: StepContext): Promise<StepResult> {
  const view = ctx.state.look as { cells?: OrganismSummary[]; scheduled?: string[]; totals?: { spentUsd: number; assumedUsd?: number; limitUsd: number } } | undefined;
  const codes = (ctx.state.codes as { standing?: { cell: string; code: string; step: string; count: number; signature: string; state: string }[] } | undefined)?.standing ?? [];
  const cfg = ctx.config as { stallAfterMinutes?: number; complexityMax?: number | null; codifiabilityMin?: number | null; onStabilityAlone?: boolean; rewriteAt?: number | null; rewriteUsd?: number };

  const settings: NurseSettings = {
    stallAfterMs: (cfg.stallAfterMinutes ?? 5) * 60_000,
    // null in config means "switched off here" — distinct from absent, which takes the shipped default
    ...(cfg.complexityMax !== null ? { complexityMax: cfg.complexityMax ?? 3 } : {}),
    ...(cfg.codifiabilityMin !== null ? { codifiabilityMin: cfg.codifiabilityMin ?? 0.8 } : {}),
    onStabilityAlone: cfg.onStabilityAlone === true,
    ...(cfg.rewriteAt !== null ? { rewrite: { rewriteAt: cfg.rewriteAt ?? 0.2, rewriteUsd: cfg.rewriteUsd ?? 20 } } : {}),
  };

  const path = statePath(ctx);
  const state = readState(path);
  const totals = view?.totals;
  // She does not diagnose herself.
  const swept = (view?.cells ?? []).filter((c) => c.name !== ctx.cell);
  const { rows, nextState } = sweepOnce(
    state,
    swept,
    codes,
    settings,
    Date.now(),
    // what was taken for calls of unknown price is as gone as the rest: the ledger will not promise it again
    Boolean(totals && totals.limitUsd > 0 && totals.spentUsd + (totals.assumedUsd ?? 0) >= totals.limitUsd),
  );
  // A wire is a fact about the whole organism: the schedule's occasions and her own verdicts count as
  // announced too, or every scheduled cell and every reader of hers would look like nobody feeds it.
  const ownTypes = (view?.cells ?? []).find((c) => c.name === ctx.cell)?.produces ?? [];
  const waitsForNobody = danglingConsumes(swept, [...(view?.scheduled ?? []), ...ownTypes]);

  writeJsonAtomic(path, nextState);

  const emit = emissionsFor(rows);
  return {
    output: {
      emit,
      sweep: nextState.sweep,
      looked: rows.length,
      said: emit.length,
      waitsForNobody,
      rows: rows.filter((r) => r.transition || r.advisories.length),
    },
    evidence: [path],
  };
}
