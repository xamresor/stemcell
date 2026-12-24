// A watcher: the part of a cell that looks at one place outside, all the time, and says what is new there.
//
// WHY (2026-12-24). A chat used to be read by a tick a minute that went through the queue. On one machine that was two
// thirds of all runs, nearly every one of them found nothing, and the line it held kept other work waiting. Now a cell
// that brings things in keeps its eyes open beside the queue, and only what it has found becomes a message.
//
// The genome says how to look once: from which place on, and what is new. Everything else is done here: when to look
// again, what to do when the place does not answer, and that nothing gets lost or comes twice. The place it has got to
// is written down after its messages are in the queue, so a crash between the two brings them again, and the queue knows
// them by their key.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadJson, saveJson, type Medium } from "@stem-cell/medium";
import type { FanOut } from "./routing.js";
import type { Cell } from "./runtime.js";
import { hideSecrets } from "./secrets.js";
import type { StepContext } from "./steps.js";

export interface WatchContext {
  /** what the last look left behind: a cursor, a mark, whatever this place needs. `{}` the first time */
  state: Record<string, unknown>;
  config: Record<string, unknown>;
  paths: StepContext["paths"];
  /** fires when somebody asks this process to end, or when the look has taken too long. Hand it to every call outside */
  signal: AbortSignal;
}

export interface Look {
  /** what is new. The key is the place's own name for it: the same thing seen twice is one message */
  emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[];
  state: Record<string, unknown>;
  /** something here only a person can put right */
  needsHuman?: string;
  note?: string;
}

export type LookFn = (ctx: WatchContext) => Promise<Look>;

const STEP = "watch";
const LOOK_LIMIT_MS = 2 * 60_000;
const RETRY_MS = { first: 2_000, longest: 60_000 };
/** A place that is away for a moment is no news. After this long a person hears of it, once. */
const TELL_AFTER_MS = 5 * 60_000;

/** Also ends when the look itself does not listen to its signal. */
const within = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise((done, failed) => {
    const over = (): void => failed(signal.reason as Error);
    if (signal.aborted) over();
    signal.addEventListener("abort", over, { once: true });
    work.then(done, failed).finally(() => signal.removeEventListener("abort", over));
  });

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((done) => {
    if (signal.aborted) return done();
    const alarm = setTimeout(done, ms);
    signal.addEventListener("abort", () => (clearTimeout(alarm), done()), { once: true });
  });

export class Watch {
  private readonly cursor: string;

  constructor(
    private readonly cell: Cell,
    private readonly medium: Medium,
    private readonly look: LookFn,
  ) {
    this.cursor = join(cell.paths.cellOut, "cursor.json");
  }

  /** The watcher that the manifest names, or nothing when it names none. */
  static async of(cell: Cell, medium: Medium): Promise<Watch | undefined> {
    const { watch } = cell.manifest;
    if (!watch) return undefined;
    const path = join(cell.paths.cellRoot, watch.module);
    if (!existsSync(path)) throw new Error(`${cell.manifest.name}: its watcher ${watch.module} is not there`);
    const { default: look } = (await import(pathToFileURL(path).href)) as { default?: unknown };
    if (typeof look !== "function") throw new Error(`${path}: a watcher must default-export a function`);
    return new Watch(cell, medium, look as LookFn);
  }

  /** One look. What it found is in the queue when this returns. */
  async turn(stop: AbortSignal = new AbortController().signal): Promise<Look & { sent: FanOut[] }> {
    const began = this.medium.clock.now();
    const signal = AbortSignal.any([stop, AbortSignal.timeout(LOOK_LIMIT_MS)]);
    const state = loadJson<Record<string, unknown>>(this.cursor, {});
    const seen = await within(this.look({ state, config: this.cell.config, paths: this.cell.paths, signal }), signal);
    const sent = seen.emit.map((e) => this.cell.send(e.type, e.payload, e.idempotency_key));
    if (JSON.stringify(seen.state) !== JSON.stringify(state)) saveJson(this.cursor, seen.state);
    if (seen.needsHuman) this.tell("needs_human", seen.needsHuman, began);
    else if (sent.length) this.tell("ok", [`${sent.length} new`, seen.note].filter(Boolean).join(", "), began);
    return { ...seen, sent };
  }

  /** Looks until it is told to stop. It never throws: a place that does not answer is asked again, more and more slowly. */
  async stay(stop: AbortSignal): Promise<void> {
    const everyMs = (this.cell.manifest.watch?.every_seconds ?? 1) * 1000;
    let failing: { times: number; since: number; told: boolean } | undefined;
    while (!stop.aborted) {
      const began = this.medium.clock.now();
      if (this.medium.delivery.paused?.() !== undefined) {
        await pause(everyMs, stop);
        continue;
      }
      try {
        const { sent } = await this.turn(stop);
        if (failing?.told) this.tell("ok", "it answers again", began);
        failing = undefined;
        if (!sent.length) await pause(began + everyMs - this.medium.clock.now(), stop);
      } catch (e) {
        if (stop.aborted) break;
        failing ??= { times: 0, since: began, told: false };
        failing.times++;
        if (!failing.told && this.medium.clock.now() - failing.since >= TELL_AFTER_MS) {
          failing.told = true;
          this.tell("needs_human", `it has not answered for ${TELL_AFTER_MS / 60_000} minutes: ${e instanceof Error ? e.message : String(e)}`, began);
        }
        await pause(Math.min(RETRY_MS.longest, RETRY_MS.first * 2 ** (failing.times - 1)), stop);
      }
    }
  }

  private tell(status: "ok" | "needs_human", note: string, began: number): void {
    const cell = this.cell.manifest.name;
    const now = this.medium.clock.now();
    this.medium.journal.append({ runId: `watch:${cell}:${now}`, cell, step: STEP, executor: "code", ms: now - began, outputHash: "", status, note: hideSecrets(note) });
  }
}
