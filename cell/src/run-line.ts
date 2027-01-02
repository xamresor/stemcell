// One journal line for each finished run: what asked for it, how it ended, how long it took and what it cost.
//
// WHY (2026-12-23). The journal knew steps only, so "is this run over?" had no answer, and which run had asked for
// which stood nowhere. Whoever tells a story about runs needs both: the owner's report, and OpenTelemetry.
//
// It has a `kind`, so it is no step and nothing that counts steps sees it (JournalPort.read). A redraw of a page gets
// none: nobody asked for it, and an open tab makes hundreds. The fields that a step has are there for older releases,
// which know no `kind` but "dtc": after a rollback they see one more step that took no money.
import type { JournalPort, StepEvent } from "@stem-cell/medium";
import type { Outcome } from "./envelope.js";
import type { Spend } from "./spend.js";

export const RUN_KIND = "run";

export interface RunLine {
  ts: string;
  cell: string;
  runId: string;
  /** what it was asked with */
  type: string;
  outcome: Outcome;
  ms: number;
  spend: Spend;
  /** the same for everything that came from one first message, through however many workers */
  trace: string;
  /** who sent the message: a worker, or "invoke" for a person or a page */
  source: string;
  /** the run that sent it, when a worker did */
  cause?: string;
  /** what it announced */
  emitted: string[];
  /** why it did not end well */
  error?: string;
}

export function writeRunLine(journal: JournalPort, r: Omit<RunLine, "ts">): void {
  const { error, ...rest } = r;
  journal.appendDtc({ kind: RUN_KIND, step: RUN_KIND, executor: "code", outputHash: "", status: "ok", ...rest, ...(error !== undefined ? { note: error } : {}) });
}

/** Finished runs, oldest first. */
export function runLines(journal: JournalPort, filter: { since?: string; cell?: string; holds?: string } = {}): RunLine[] {
  return journal
    .readRaw({ ...filter, step: RUN_KIND })
    .filter((e) => e.kind === RUN_KIND)
    .map(({ note, ...e }: StepEvent) => ({ ...e, ...(note !== undefined ? { error: note } : {}) }) as unknown as RunLine);
}
