// The verdict table — a PURE function, carried from v1's health-monitor through v2 to here unchanged.
//
// It is the whole of what the nurse is: signals in, a status and a transition out, and NOTHING done
// about it. She diagnoses; the smith is the one thing that touches the genome (decided 2026-08-01).
// v2 cells are CLI loops (no /health ports yet), so liveness is inferred from artifacts:
// "stalled" = the queue holds work but nobody has produced an event for stallAfterMs.
// Hysteresis and priorities keep v1 semantics: alerts fire on TRANSITIONS only.
export type Status = "up" | "stalled" | "paused" | "dead_letters" | "backlog";

export interface Observation {
  /** pending+processing depth on the shared spool */
  depth: number;
  /** dead-letter count on the shared spool */
  dead: number;
  /** ms since the cell's last event-log entry; undefined = no events ever seen */
  sinceLastEventMs?: number;
  /** from the cell's private ledger; undefined = no ledger (not an error) */
  budget?: { spent: number; limit: number };
}

export interface JudgeSettings {
  /** depth>0 with silence longer than this = stall candidate */
  stallAfterMs: number;
}

export interface CellRecord {
  status: Status;
  stallStreak: number;
  okStreak: number;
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
  stallStreak: 0,
  okStreak: 0,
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

  const stallCandidate = obs.depth > 0 && (obs.sinceLastEventMs === undefined || obs.sinceLastEventMs > cfg.stallAfterMs);
  next.stallStreak = stallCandidate ? prev.stallStreak + 1 : 0;
  next.okStreak = stallCandidate ? 0 : prev.okStreak + 1;

  const deadIncreased = prev.deadBaseline !== null && obs.dead > prev.deadBaseline;
  next.deadBaseline = obs.dead;
  const h = next.depthHistory;
  const backlogGrowing = h.length === 3 && h[0]! < h[1]! && h[1]! < h[2]!;
  const paused = obs.budget !== undefined && obs.budget.limit > 0 && obs.budget.spent >= obs.budget.limit;

  // hysteresis: 2 candidate sweeps to ENTER stalled, 2 clean sweeps to LEAVE it
  const stalled = prev.status === "stalled" ? next.okStreak < 2 : next.stallStreak >= 2;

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
