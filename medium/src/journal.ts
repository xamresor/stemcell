// The journal: one append-only JSONL file, and the only place a run leaves a trace.
//
// v1's mistake was keeping last-state snapshots, which answer "what is true now" and cannot answer
// "was this step stable over its last ten runs" — the question the whole cost-falling loop turns on.
//
// This file is STORAGE ONLY. v2 also kept the projections here (stability, the human inbox), which
// put the meaning of a step event in layer 1; they now live one layer up, where meaning belongs.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { realClock } from "./clock.js";
import type { ClockPort, JournalFilter, JournalPort, StepEvent } from "./ports.js";

/** The filter, applied in memory. Correct for any implementation; fast only for small stores. */
export function applyFilter(events: StepEvent[], f?: JournalFilter): StepEvent[] {
  let out = events;
  if (f?.cell) out = out.filter((e) => e.cell === f.cell);
  if (f?.step) out = out.filter((e) => e.step === f.step);
  if (f?.holds) out = out.filter((e) => JSON.stringify(e).includes(f.holds!));
  if (f?.since) out = out.filter((e) => e.ts >= f.since!);
  // The tail, in order: a projection reading "the last ten runs" wants them oldest-first once it has them.
  // `slice(-0)` is `slice(0)`, which is EVERYTHING — so a caller asking for none of it got all of it. The
  // contract suite caught this the first time it ran the same assertions against three implementations.
  if (f?.limit !== undefined && out.length > f.limit) out = f.limit === 0 ? [] : out.slice(-f.limit);
  return out;
}

/** One line, or nothing when it is no JSON: a cut line must not stop everybody who reads the journal. */
export function eventsIn(line: string): StepEvent[] {
  try {
    return [JSON.parse(line) as StepEvent];
  } catch {
    return [];
  }
}

export class FileJournal implements JournalPort {
  constructor(
    private readonly path: string,
    private readonly clock: ClockPort = realClock,
  ) {}

  append(e: Omit<StepEvent, "ts">): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify({ ts: new Date(this.clock.now()).toISOString(), ...e }) + "\n");
  }

  /** Same file, told apart by their `kind`, and deliberately invisible to read(). */
  appendDtc(e: Record<string, unknown>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify({ ts: new Date(this.clock.now()).toISOString(), ...e }) + "\n");
  }

  read(filter?: JournalFilter): StepEvent[] {
    return applyFilter(
      this.all().filter((e) => e.kind === undefined),
      filter,
    );
  }

  readRaw(filter?: JournalFilter): StepEvent[] {
    return applyFilter(this.all(), filter);
  }

  /** The whole file. A plain file cannot do better, which is exactly why there is a SQLite journal. */
  private all(): StepEvent[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .flatMap(eventsIn);
  }
}

/** A journal a test owns: same contract, nothing on disk. */
export class MemoryJournal implements JournalPort {
  private lines: StepEvent[] = [];
  constructor(private readonly clock: ClockPort = realClock) {}

  append(e: Omit<StepEvent, "ts">): void {
    this.lines.push({ ts: new Date(this.clock.now()).toISOString(), ...e } as StepEvent);
  }
  appendDtc(e: Record<string, unknown>): void {
    this.lines.push({ ts: new Date(this.clock.now()).toISOString(), ...e } as unknown as StepEvent);
  }
  read(filter?: JournalFilter): StepEvent[] {
    return applyFilter(
      this.lines.filter((e) => e.kind === undefined),
      filter,
    );
  }
  readRaw(filter?: JournalFilter): StepEvent[] {
    return applyFilter([...this.lines], filter);
  }
}
