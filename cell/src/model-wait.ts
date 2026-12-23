// "Not now" from the model's provider: a spent plan, an overloaded server, a dead login, no program at all.
//
// WHY (2026-12-23). That was a failed attempt like any other, and five attempts take a quarter of a minute. So an hour
// without the provider buried every message that needed a model, although nothing was wrong with any of them.
//
// Now the work waits and no attempt is used. The first refusal closes the door for every worker on that model, in every
// process: one call asks again when the time comes, not fifty. A person is told once, and the question closes itself
// with the next answer. The state is one line of the journal, because an install may start a new process each minute.
import type { ClockPort, JournalPort, ModelFailure, StepEvent } from "@stem-cell/medium";
import { RunStopped } from "./diagnostics.js";

/** Whose lines these are. Not a worker: the fact is about all of them, and the step is the model's name. */
export const MODEL_SOURCE = "model";

/** However long the provider asks for, somebody looks again after an hour: a person may have paid or signed in. */
const LONGEST_MS = 60 * 60_000;

/**
 * One message may be refused for what is in it (more tokens than the plan allows in a minute) while the model answers
 * everybody else. It would close the door again and again. After this many refusals, each followed by an answer to
 * somebody else, the trouble is the message's own.
 */
const OWN_FAULT_AFTER = 5;

/** The refused message comes back a little after the others: if it was refused for itself, their answers show it. */
const BEHIND_MS = 60_000;

/** The model cannot be asked now. Not a failure of the step: the run is put back and goes on later. */
export class ModelUnavailable extends RunStopped {
  constructor(
    message: string,
    readonly untilMs: number,
  ) {
    super(message);
    this.name = "ModelUnavailable";
  }
}

export class ModelWait {
  constructor(
    private readonly journal: JournalPort,
    private readonly clock: ClockPort,
    /** the port's name, and the model a worker chose over it */
    private readonly model: string,
  ) {}

  private lines(limit: number): StepEvent[] {
    return this.journal.read({ cell: MODEL_SOURCE, step: this.model, limit });
  }

  private write(runId: string, status: "ok" | "needs_human", note: string, more: Record<string, unknown> = {}): void {
    this.journal.append({ runId, cell: MODEL_SOURCE, step: this.model, executor: "code", ms: 0, outputHash: "", status, note, ...more });
  }

  private name = (): string => `${this.model}:${this.clock.now()}`;

  /** Is the door closed, and what did the provider say? */
  closed(): ModelUnavailable | undefined {
    const last = this.lines(1)[0];
    const until = last?.status === "needs_human" ? Date.parse(String(last.until)) : 0;
    return until > this.clock.now() ? new ModelUnavailable(String(last!.note), until) : undefined;
  }

  /** The provider refused `key`. Undefined = this is the message's own failure, not the provider's. */
  refused(e: ModelFailure, key: string): ModelUnavailable | undefined {
    const lines = this.lines(500);
    const own = lines.filter((l, i) => l.refused === key && lines[i + 1]?.status === "ok").length;
    if (e.retryAfterMs === undefined || own >= OWN_FAULT_AFTER) return undefined;
    const until = this.clock.now() + Math.min(e.retryAfterMs, LONGEST_MS);
    const last = lines.at(-1);
    const note = `${e.message.slice(0, 300)} — the work waits, no attempt is used, and it goes on by itself when the model answers`;
    // the same name while it lasts, so a person has one question open and not one for every try
    this.write(last?.status === "needs_human" ? last.runId : this.name(), "needs_human", note, { until: new Date(until).toISOString(), refused: key });
    return new ModelUnavailable(note, until + BEHIND_MS);
  }

  answered(): void {
    if (this.lines(1)[0]?.status === "needs_human") this.write(this.name(), "ok", "the model answers again");
  }
}
