// The canary — what keeps a crystallized step honest after it stopped calling the model.
//
// A step promoted to `code` is deterministic only over the input classes it was shadowed on. Then
// the world moves: a form gains a field, a counterparty renames a status, the model's own answer
// would now differ. Nothing would notice, because the model is no longer being asked. That is false
// determinism, and it is the expensive kind of wrong — silent and permanent.
//
// So a crystallized step keeps a sampled guard. Three deliberate choices:
//
//   1. The code path stays the truth on a canary run. The comparison is a measurement, not a veto.
//   2. Confirmation before action: one divergence is `pending`, because the reference itself is
//      non-deterministic and will occasionally disagree with nothing wrong.
//   3. De-optimization is runtime state, never a manifest rewrite. On confirmed drift the engine
//      stops trusting the compiled path and asks the model again; the declaration of intent is
//      untouched and a human clears the quarantine after looking. A JIT discards compiled code —
//      it does not edit your source.
import { createHash } from "node:crypto";
import { loadJson, saveJson, type JournalPort } from "@stem-cell/medium";
import type { Goal } from "./config.js";

/** Deterministic sampling: no RNG, so a run's behaviour is reproducible from its runId. */
export function shouldSample(rate: number, runId: string, step: string): boolean {
  if (!(rate > 0)) return false;
  if (rate >= 1) return true;
  const h = createHash("sha256").update(`${runId}\n${step}`).digest();
  return h.readUInt32BE(0) / 0xffff_ffff < rate;
}

export interface QuarantineEntry {
  cell: string;
  step: string;
  since: string;
  reason: string;
  /** the input class the drift was confirmed on — the first thing a human should look at */
  signature?: string;
}

/** The de-optimization record: which crystallized steps are currently not trusted. */
export class Quarantine {
  constructor(private readonly path: string) {}

  private read(): QuarantineEntry[] {
    return loadJson<QuarantineEntry[]>(this.path, []);
  }
  has(cell: string, step: string): boolean {
    return this.read().some((e) => e.cell === cell && e.step === step);
  }
  entry(cell: string, step: string): QuarantineEntry | undefined {
    return this.read().find((e) => e.cell === cell && e.step === step);
  }
  add(entry: QuarantineEntry): void {
    if (this.has(entry.cell, entry.step)) return;
    saveJson(this.path, [...this.read(), entry]);
  }
  /** A human's act: they looked, and either the code was fixed or the drift was accepted. */
  clear(cell: string, step: string): boolean {
    const before = this.read();
    const after = before.filter((e) => !(e.cell === cell && e.step === step));
    if (after.length === before.length) return false;
    saveJson(this.path, after);
    return true;
  }
  list(): QuarantineEntry[] {
    return this.read();
  }
}

export interface CanaryVerdict {
  compared: number;
  diverged: number;
  /** drift confirmed on this input class — repetition, not a single flake */
  confirmedOn?: string;
}

/** Some of a step's runs are not sure, and only some of the others are checked: so far back a full sample lies. */
const RUNS_PER_CHECK = 100;

/** The last checks of a version since it was let on, no more than the goal wants. */
export function checksOf(journal: JournalPort, cell: string, step: string, o: { version: number; since: string; goal: Goal }): { of: number; differed: number; lost: number } {
  const checks = journal
    .read({ cell, step, since: o.since, limit: o.goal.sample * RUNS_PER_CHECK })
    .filter((e) => e.canary === true && e.shadowMatched !== undefined && (e.learned ?? 0) === o.version)
    .slice(-o.goal.sample);
  return { of: checks.length, differed: checks.filter((e) => e.shadowMatched === false).length, lost: checks.filter((e) => e.lost).length };
}

/**
 * Has code that this machine learned stopped being as good as its owner wants it? Looks at its last checks, whatever they
 * were about. The rule below waits for the same input class twice, and no two letters are the same, so there it would
 * wait for ever.
 *
 * One difference may be the model's mood. Whoever asks for a hundred of a hundred leaves no room for moods, and where
 * something must not get lost (`compare.dear`), one that is lost is enough.
 */
export function hasDrifted(journal: JournalPort, cell: string, step: string, o: { version: number; since: string; goal: Goal; confirmAfter: number }): boolean {
  const { of, differed, lost } = checksOf(journal, cell, step, o);
  return lost > 0 || (differed >= (o.goal.goal === 100 ? 1 : o.confirmAfter) && (100 * (of - differed)) / of < o.goal.goal - 1e-9);
}

/**
 * Read the canary stream for one step out of the journal.
 *
 * Confirmation is per input class and order-sensitive: a class whose most recent canary matched is
 * healed, whatever happened before it. Deliberately narrower than the generic DTC projection, which
 * clears a fault as soon as any later run succeeds — on a canary that would be every next run, and
 * drift would never survive long enough to be confirmed.
 */
export function canaryVerdict(journal: JournalPort, cell: string, step: string, opts: { confirmAfter: number }): CanaryVerdict {
  // REQUIRED, not `?? 2`. "Two divergences confirm drift" is a judgement about how much noise a
  // non-deterministic reference may produce before somebody is told, and a module whose job is to
  // COUNT divergences does not get to make that call for every deployment there will ever be. It
  // lives in `config/organism.json` under `policy.confirmAfter`.
  const { confirmAfter } = opts;
  const events = journal.read({ cell, step }).filter((e) => e.canary === true && e.shadowMatched !== undefined);
  const byClass = new Map<string, boolean[]>();
  for (const e of events) {
    const cls = String(e.inputHash ?? "");
    byClass.set(cls, [...(byClass.get(cls) ?? []), e.shadowMatched === true]);
  }
  let confirmedOn: string | undefined;
  for (const [cls, matches] of byClass) {
    if (matches[matches.length - 1]) continue; // the latest comparison on this class agreed
    if (matches.filter((m) => !m).length >= confirmAfter) confirmedOn = cls;
  }
  return {
    compared: events.length,
    diverged: events.filter((e) => e.shadowMatched === false).length,
    ...(confirmedOn !== undefined ? { confirmedOn } : {}),
  };
}
