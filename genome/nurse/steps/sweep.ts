// The sweep — signals in, verdicts out, and nothing done about any of them.
//
// The nurse only issues verdicts (decided 2026-08-01). She never heals, never forges, never restarts
// anything: the smith is the one thing that touches the genome. That division is why every type she
// produces is a FACT — `complexity_exceeded`, not `differentiation_requested`. A cell that names an
// action it does not perform will one day be believed, and then somebody will build on the promise.
//
// Two things came over from v2 unchanged because both encode a bug that cost real hours:
//   · the judge's hysteresis — two candidate sweeps to enter a stall, two clean ones to leave it, so a
//     cell that blinks does not page anybody.
//   · the episode LAW in advise.ts — a verdict fires ONCE per episode, an unknown measurement leaves the
//     latch alone, and a cleared condition drops it so a recurrence can speak again. v1 had two
//     hand-copied versions of that loop whose asymmetry hid two bugs.
//
// What changed: the signals arrive as data. v2's nurse read the event log, the spool and each cell's
// budget ledger by path; here `look` and `codes` are declared observations and layer 2 computes them.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { advise, type Advisory, type CheckResult } from "./advise.js";
import { initialRecord, judge, type CellRecord, type JudgeSettings, type Transition } from "./judge.js";
import { promotionReady } from "./maturation.js";

export interface NurseSettings extends JudgeSettings {
  /** steps.length above this → a complexity verdict; undefined = the check is off */
  complexityMax?: number;
  /** measured stability at or above this on an ai step → a codability verdict; undefined = off */
  codifiabilityMin?: number;
  /**
   * How many clean shadow comparisons license the word `codable`. Undefined = judge on stability
   * alone, which is the weaker signal, and the advisory says so out loud.
   */
  promotionWindow?: number;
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
  transition?: Transition;
  advisories: Advisory[];
}

/** The five things she may say, and every one of them is an observation. */
export const VERDICT_TYPES = {
  unhealthy: "task.ops.cell_unhealthy",
  recovered: "task.ops.cell_recovered",
  complexity: "task.ops.complexity_exceeded",
  codable: "task.ops.step_codifiable",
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
  lastEventTs?: string;
  complexity?: number;
  /** the wire this cell is on — what it waits for and what it announces */
  consumes?: string[];
  produces?: string[];
  stability?: { step: string; executor: string; measured?: number; shadow?: { judged: number; matched: number } }[];
}

/** Pure: the whole verdict pass, so a test needs neither a disk nor a clock. */
/**
 * Which cells wait for a type nobody in this organism announces — a FACT, computed from the manifests.
 *
 * It is no longer a verdict, and that is a rule about what a cell IS (Romans, 2026-08-19): **a cell's job
 * is to produce its artifacts and announce its event; nothing beyond that is its concern.** Who listens,
 * and whether anybody brings it work, is the organism's business — so a cell nobody feeds is not broken,
 * it is idle, and idle is a legitimate state. The symmetric case was settled the same way on 2026-08-02:
 * announcing a type nobody consumes is normal too.
 *
 * The number stays visible where facts live — the wiring map (`npm run graph`) and the organism view — and
 * stops arriving as a decision with an owner and a deadline. A nurse who asks a person to sign for a cell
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

export function sweepOnce(
  state: NurseState,
  cells: OrganismSummary[],
  dtcs: { cell: string; code: string; step: string; count: number; signature: string; state: string }[],
  settings: NurseSettings,
  nowMs: number,
  /** the pool is organism-wide: when it is spent, every cell is in anabiosis, not just one */
  poolExhausted = false,
  /**
   * Types announced by something outside `cells`: the schedule's occasions, and the nurse's own
   * produces[] — she is filtered out of the list she sweeps (she does not diagnose herself), and
   * without this every consumer of her verdicts would read as waiting for a message nobody sends.
   */
  announcedElsewhere: string[] = [],
): { rows: SweepRow[]; nextState: NurseState } {
  const sweepIdx = state.sweep + 1;
  const rows: SweepRow[] = [];
  const records: Record<string, CellRecord> = { ...state.cells };
  // Computed over the WHOLE organism, once: a wire is a fact about two cells, not about one. Kept as a
  // FACT and no longer raised as a verdict (2026-08-19) — see danglingConsumes for the rule.
  const wiringFacts = danglingConsumes(cells, announcedElsewhere);

  for (const c of cells) {
    const obs = {
      depth: c.backlog,
      dead: c.dead,
      ...(c.lastEventTs !== undefined ? { sinceLastEventMs: Math.max(0, nowMs - Date.parse(c.lastEventTs)) } : {}),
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
    if (settings.codifiabilityMin !== undefined) {
      for (const st of c.stability ?? []) {
        if (st.executor !== "ai") continue; // only a generative step can become code
        // Two different strengths of evidence, and which one spoke is the point. STABILITY says the
        // step keeps giving the same answer — a candidate. A clean SHADOW window says somebody's code
        // reproduced it — a licence. When a window is configured it decides, and a merely-stable step
        // stays quiet instead of being announced as ready.
        const promotion = settings.promotionWindow !== undefined ? promotionReady(st.shadow, settings.promotionWindow) : undefined;
        if (promotion && !promotion.ready) continue; // evidence started but is not in yet, and unknown is not a verdict
        checks.push({
          latchKey: `codable:${st.step}`,
          envType: VERDICT_TYPES.codable,
          value: st.measured, // undefined below the minimum run count — insufficient evidence is not a verdict
          condition: (v) => v >= settings.codifiabilityMin!,
          payload: {
            cell: c.name,
            step: st.step,
            codifiability: st.measured,
            codifiability_min: settings.codifiabilityMin,
            ...(promotion ? { shadow_judged: promotion.judged, shadow_matched: promotion.matched } : {}),
          },
          detail: promotion
            ? `code-check: step "${st.step}" is stable at ${st.measured} and a code path reproduced it ${promotion.matched}/${promotion.judged} times — a candidate WITH evidence`
            : `code-check: step "${st.step}" is stable at ${st.measured} ≥ ${settings.codifiabilityMin} and still ai — a candidate on STABILITY ALONE, never shadowed, so this is not proof`,
        });
      }
    }
    // Wiring is always on, and for the same reason as diagnostics: a cell waiting for a type nobody
    // sends is not a threshold anybody would want to tune, it is a fact about the map.
    // No wiring verdict is raised here any more. A cell waiting for work nobody sends is idle, not faulty,
    // and idleness does not need a person's signature. The fact itself is not lost: `danglingConsumes` is
    // what the wiring map prints and what the organism view carries.
    // a wire somebody has since connected drops its latch, so a later break can speak again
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

    const advisories = advise(next.commands, checks);
    records[c.name] = next;
    rows.push({ cell: c.name, status: next.status, depth: c.backlog, dead: c.dead, ...(transition ? { transition } : {}), advisories });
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
        payload: { cell: r.cell, from: r.transition.from, to: r.transition.to, flapping: r.transition.flapping, depth: r.depth, dead: r.dead },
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
  const view = ctx.state.look as { cells?: OrganismSummary[]; scheduled?: string[]; totals?: { spentUsd: number; limitUsd: number } } | undefined;
  const codes = (ctx.state.codes as { standing?: { cell: string; code: string; step: string; count: number; signature: string; state: string }[] } | undefined)?.standing ?? [];
  const cfg = ctx.config as { stallAfterMinutes?: number; complexityMax?: number | null; codifiabilityMin?: number | null; promotionWindow?: number | null };

  const settings: NurseSettings = {
    stallAfterMs: (cfg.stallAfterMinutes ?? 15) * 60_000,
    // null in config means "switched off here" — distinct from absent, which takes the shipped default
    ...(cfg.complexityMax !== null ? { complexityMax: cfg.complexityMax ?? 3 } : {}),
    ...(cfg.codifiabilityMin !== null ? { codifiabilityMin: cfg.codifiabilityMin ?? 0.8 } : {}),
    // null here means "judge on stability alone" — a deliberate downgrade, not an absence
    ...(cfg.promotionWindow !== null ? { promotionWindow: cfg.promotionWindow ?? 10 } : {}),
  };

  const path = statePath(ctx);
  const state = readState(path);
  const totals = view?.totals;
  const { rows, nextState } = sweepOnce(
    state,
    // She does not diagnose herself — but a wire is a fact about the whole organism, so her own
    // produces[] must still count as announced or every consumer of her verdicts reads as broken.
    (view?.cells ?? []).filter((c) => c.name !== ctx.cell),
    codes,
    settings,
    Date.now(),
    Boolean(totals && totals.limitUsd > 0 && totals.spentUsd >= totals.limitUsd),
    // the schedule's occasions, plus her own verdicts — see the parameter's note
    [...(view?.scheduled ?? []), ...((view?.cells ?? []).find((c) => c.name === ctx.cell)?.produces ?? [])],
  );

  mkdirSync(ctx.paths.cellOut, { recursive: true });
  writeFileSync(path, JSON.stringify(nextState, null, 2));

  const emit = emissionsFor(rows);
  return {
    output: {
      emit,
      sweep: nextState.sweep,
      looked: rows.length,
      said: emit.length,
      rows: rows.filter((r) => r.transition || r.advisories.length),
    },
    evidence: [path],
  };
}
