// The verdict table — a PURE function, carried from v1's health-monitor through v2 to here unchanged.
//
// It is the whole of what the nurse is: signals in, a status and a transition out, and NOTHING done
// about it. She diagnoses; the smith is the one thing that touches the genome (decided 2026-08-01).
// "stalled" is one plain fact: a message lies there and the cell does not take it. Layer 2 shows how long already, and a
// cell that is at another message, was put off or is switched off leaves none. Until 2026-12-24 it was guessed from the
// silence of the journal, and two sweeps had to agree before anybody believed it.
// Priorities keep v1 semantics: alerts fire on TRANSITIONS only.
export type Status = "up" | "stalled" | "paused" | "dead_letters" | "backlog";

export interface Observation {
  /** pending+processing depth on the shared spool */
  depth: number;
  /** dead-letter count on the shared spool */
  dead: number;
  /** for so long the cell has not taken a message that it could take; undefined = there is none */
  untakenMs?: number;
  /** from the cell's private ledger; undefined = no ledger (not an error) */
  budget?: { spent: number; limit: number };
}

export interface JudgeSettings {
  /** a message that lies there longer than this = stalled */
  stallAfterMs: number;
}

export interface CellRecord {
  status: Status;
  /** dead count at last sweep; null = never observed (first sweep is baseline, not an increase) */
  deadBaseline: number | null;
  /** last 3 depths — backlog = strictly growing across all 3 */
  depthHistory: number[];
  /** once-per-episode advisory latches (see advise.ts — the episode LAW lives there) */
  commands: Record<string, boolean>;
  /** sweep indices of past transitions (flap window) */
  transitionSweeps: number[];
}

export interface Transition {
  from: Status;
  to: Status;
  severity: Status | "recovered";
  flapping: boolean;
}

export const initialRecord = (): CellRecord => ({
  status: "up",
  deadBaseline: null,
  depthHistory: [],
  commands: {},
  transitionSweeps: [],
});

const FLAP_WINDOW = 10;
const FLAP_COUNT = 3;

export function judge(
  prev: CellRecord,
  obs: Observation,
  sweepIdx: number,
  cfg: JudgeSettings,
): { next: CellRecord; transition?: Transition } {
  const next: CellRecord = {
    ...prev,
    commands: { ...prev.commands },
    depthHistory: [...prev.depthHistory, obs.depth].slice(-3),
    transitionSweeps: [...prev.transitionSweeps],
  };

  const deadIncreased = prev.deadBaseline !== null && obs.dead > prev.deadBaseline;
  next.deadBaseline = obs.dead;
  const h = next.depthHistory;
  const backlogGrowing = h.length === 3 && h[0]! < h[1]! && h[1]! < h[2]!;
  const paused = obs.budget !== undefined && obs.budget.limit > 0 && obs.budget.spent >= obs.budget.limit;

  const stalled = (obs.untakenMs ?? 0) > cfg.stallAfterMs;

  let target: Status;
  if (stalled) target = "stalled";
  else if (paused) target = "paused";
  else if (deadIncreased) target = "dead_letters";
  else if (backlogGrowing) target = "backlog";
  else target = "up";

  next.status = target;
  if (target === prev.status) return { next };

  next.transitionSweeps.push(sweepIdx);
  const recent = next.transitionSweeps.filter((s) => sweepIdx - s < FLAP_WINDOW).length;
  return {
    next,
    transition: {
      from: prev.status,
      to: target,
      severity: target === "up" ? "recovered" : target,
      flapping: recent >= FLAP_COUNT,
    },
  };
}
