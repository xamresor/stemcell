// Trouble codes — OBD-II for the organism.
//
// When the runtime detects a fault it writes a STANDARD code plus a freeze-frame to the same
// journal, discriminated by kind:"dtc". The code is set by the runtime FROM ARTIFACTS, never from
// what an agent claims: a check-engine light wired to the agent's opinion is an inverted trust
// boundary, which is exactly the flaw an early review found in v1.
//
// pending → confirmed filters the guard's own flakiness the way a car confirms a fault across drive
// cycles, and diagnose() is a PROJECTION of the journal — no second store, nothing to keep in sync.
import type { JournalPort, StepEvent } from "@stem-cell/medium";
import type { RunOutcome } from "./steps.js";

/** Spine codes: runtime-emitted and free for every cell, like OBD's SAE-standard P0xxx. */
export const SPINE_CODES = {
  SIGNATURE_MISMATCH: "S0-signature-mismatch",
  SCHEMA_INVALID: "S0-schema-invalid",
  CANARY_DIVERGENCE: "S0-canary-divergence",
  BUDGET_EXCEEDED: "S0-budget-exceeded",
  NEEDS_HUMAN: "S0-needs-human",
  TIMEOUT: "S0-timeout",
  STEP_FAILED: "S0-step-failed",
} as const;
export type SpineCode = (typeof SPINE_CODES)[keyof typeof SPINE_CODES];

/** Throw from a step to raise a DECLARED domain code (P1-*, listed in the manifest). */
export class CellFault extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "CellFault";
  }
}

/**
 * The run stops here and is not judged: no money, no model, or the message is somebody else's now. Not an outcome of
 * the step, so no attempt is used and no code is raised; the runtime decides what becomes of the message.
 */
export abstract class RunStopped extends Error {
  /** what the run had done and paid by then: a receipt that says $0 for it would be the old false zero */
  soFar?: Omit<RunOutcome, "status" | "error">;
}

/** Whoever was asked to act ended, or was ended, without saying how it went. What happened outside by then, nobody knows. */
export class NoAnswer extends Error {
  constructor(
    /** "its worker", or the service */
    readonly who: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "NoAnswer";
  }
}

export interface FreezeFrame {
  executor: string;
  /** the input-class signature, and also the pending→confirmed grouping key */
  inputHash: string;
  aiHash?: string;
  codeHash?: string;
  costUsd?: number;
  note?: string;
}

export interface DtcEvent {
  ts: string;
  kind: "dtc";
  code: string;
  cell: string;
  step: string;
  runId: string;
  signature: string;
  freeze: FreezeFrame;
}

export function codeForError(e: unknown): string {
  if (e instanceof CellFault) return e.code;
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  if (/timeout|timed out|etimedout|deadline/.test(msg)) return SPINE_CODES.TIMEOUT;
  if (/budget|ceiling|overspend|over-spend|exceed/.test(msg)) return SPINE_CODES.BUDGET_EXCEEDED;
  return SPINE_CODES.STEP_FAILED;
}

export function emitDtc(
  journal: JournalPort,
  d: { code: string; cell: string; step: string; runId: string; freeze: FreezeFrame },
): void {
  journal.appendDtc({
    kind: "dtc",
    code: d.code,
    cell: d.cell,
    step: d.step,
    runId: d.runId,
    signature: d.freeze.inputHash,
    freeze: d.freeze,
  });
}

export type DtcState = "pending" | "confirmed" | "cleared";

export interface Dtc {
  code: string;
  cell: string;
  step: string;
  state: DtcState;
  count: number;
  firstTs: string;
  lastTs: string;
  runId: string;
  signature: string;
  freeze: FreezeFrame;
}

/**
 * Group by (cell, step, code, input class). A group is CLEARED once a later, different run of the
 * same step logged an ok step-event — drift healed; the shadow run's own co-emitted ok event is
 * excluded by runId. Otherwise CONFIRMED at `confirmAfter` occurrences, else PENDING, because a
 * lone guard flake is not a fault.
 */
export function diagnose(journal: JournalPort, opts: { confirmAfter: number }): Dtc[] {
  // REQUIRED. Same reasoning as the canary: counting occurrences is this module's job, deciding how
  // many of them make a fault is `policy.confirmAfter` in config/organism.json.
  const { confirmAfter } = opts;
  const all = journal.readRaw();
  const dtcs = all.filter((e) => (e as { kind?: string }).kind === "dtc") as unknown as DtcEvent[];
  const okSteps = all.filter((e: StepEvent) => e.kind === undefined && (e.status ?? "ok") === "ok");

  const groups = new Map<string, DtcEvent[]>();
  for (const d of dtcs) {
    const k = `${d.cell}|${d.step}|${d.code}|${d.signature}`;
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }

  const out: Dtc[] = [];
  for (const evs of groups.values()) {
    evs.sort((a, b) => (a.ts < b.ts ? -1 : 1));
    const first = evs[0]!;
    const last = evs[evs.length - 1]!;
    const healed = okSteps.some((e) => e.cell === last.cell && e.step === last.step && e.runId !== last.runId && e.ts > last.ts);
    out.push({
      code: last.code,
      cell: last.cell,
      step: last.step,
      state: healed ? "cleared" : evs.length >= confirmAfter ? "confirmed" : "pending",
      count: evs.length,
      firstTs: first.ts,
      lastTs: last.ts,
      runId: last.runId,
      signature: last.signature,
      freeze: last.freeze,
    });
  }
  return out.sort((a, b) => (a.lastTs < b.lastTs ? 1 : -1));
}

/** Read-codes: everything currently standing. */
export function readCodes(journal: JournalPort, opts: { confirmAfter: number }): Dtc[] {
  return diagnose(journal, opts).filter((d) => d.state !== "cleared");
}
