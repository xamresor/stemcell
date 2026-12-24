// What the model was asked and what it answered, kept so that a code path can be tried on it for nothing.
//
// WHY (2026-12-23, the idea is AgentRun's backtest). A shadow run judges a draft on new messages only: change one rule,
// and ten more have to arrive before anybody knows whether it was for the better. Those answers are paid for already.
// Kept, they are the test set of every next draft (rehearsal.ts).
//
// They stay on this machine, in the worker's own folder. A case holds the message, and that may be a person's words, so
// none is older than a month.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadJson, saveJson, type ClockPort } from "@stem-cell/medium";
import { asksModel, type StepDef } from "./manifest.js";
import { isPlain } from "./progress.js";
import type { StepContext } from "./steps.js";
import type { TrustLabel } from "./trust.js";

const OLDEST_MS = 30 * 24 * 60 * 60 * 1000;

/** More than this is a document, and two hundred of them are somebody's disk. */
const MAX_CHARS = 250_000;

/**
 * COUNTED 2026-12-23 on the answers of a live bot. A third of the kept answers is the exam of new code (learned.ts). Of
 * fifty that is 17, and 17 cannot tell code that settles 45 letters in a hundred from code that settles 50. And with
 * fifty kept, nobody has more to write from after the first week, so code that was weak then would stay so.
 */
const KEPT = 200;

export interface Case {
  at: string;
  runId: string;
  type: string;
  input: Record<string, unknown>;
  /** what the steps before this one had given */
  state: Record<string, unknown>;
  /** the label of the run as the step saw it */
  trust?: TrustLabel;
  /** the model's answer */
  output: unknown;
  /** which model gave it, and whose it is; absent in cases older than 3.31.0 */
  model?: string;
  provider?: string;
  costUsd?: number;
}

/**
 * How many cases a step keeps: what its manifest says, or two hundred for every step that asks a model. A first draft is
 * written from them, and other models are measured on them.
 */
export const casesKept = (s: StepDef): number => s.cases ?? (asksModel(s) ? KEPT : 0);

/** The question as it stands before the step, because a draft may change it on the way. Undefined = JSON cannot hold it. */
export function questionOf(ctx: StepContext): string | undefined {
  if (!isPlain(ctx.input) || !isPlain(ctx.state)) return undefined;
  const body = JSON.stringify({ input: ctx.input, state: ctx.state, trust: ctx.trust });
  return body.length <= MAX_CHARS ? body : undefined;
}

export const casesFolder = (cellOut: string, step: string): string => join(cellOut, "cases", step);

/** Its name begins with the time since when it is here. */
export const caseName = (sinceMs: number, runId: string): string => `${String(sinceMs).padStart(14, "0")}-${runId.replace(/[^\w.-]+/g, "_").slice(-80)}.json`;

/** The names begin with the time, so sorted by name is sorted by age. */
const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : []);

/** The kept cases of one step, oldest first. */
export function casesOf(cellOut: string, step: string): Case[] {
  const dir = casesFolder(cellOut, step);
  return files(dir).map((f) => loadJson<Case>(join(dir, f), {} as Case));
}

/** How many there are, without reading them. */
export const countCases = (cellOut: string, step: string): number => files(casesFolder(cellOut, step)).length;

export class CaseStore {
  constructor(
    private readonly cellOut: string,
    private readonly clock: ClockPort,
  ) {}

  /** Asked when a worker is opened: one that has stopped running must not keep them for ever. */
  forgetOld(): void {
    const all = join(this.cellOut, "cases");
    if (!existsSync(all)) return;
    for (const step of readdirSync(all)) this.trim(join(all, step), Infinity);
  }

  keep(step: StepDef, question: string, c: Pick<Case, "runId" | "type" | "output" | "model" | "provider" | "costUsd">): void {
    const now = this.clock.now();
    const dir = casesFolder(this.cellOut, step.name);
    saveJson(join(dir, caseName(now, c.runId)), { at: new Date(now).toISOString(), ...(JSON.parse(question) as object), ...c });
    this.trim(dir, casesKept(step));
  }

  private trim(dir: string, newest: number): void {
    const names = files(dir);
    const from = this.clock.now() - OLDEST_MS;
    names.forEach((f, i) => {
      if (names.length - i > newest || Number(f.slice(0, 14)) < from) rmSync(join(dir, f), { force: true });
    });
  }
}
