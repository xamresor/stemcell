// step "collect" — read the cards the deployment pointed at, compute the four lists. Zero tokens.
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { flags, type Flags } from "./flags.js";
import { readStore } from "./store.js";

const DEFAULT_STAGES = ["Sourced", "Contacted", "Screening", "Submitted to Client", "Interview", "Offer", "Placed"];

export interface CollectOut extends Flags { today: string; hasAny: number }

/** The calendar day of a moment on this organism's clock (`timezone` in config/organism.json), not on UTC's. */
export const localDay = (ms: number, timeZone: unknown): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: String(timeZone ?? "UTC"), year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

export default async function collectStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config;
  const declared = String(cfg["dataDir"] ?? "").trim();
  if (!declared) return { output: null, needsHuman: "this instance has not said where the картотека lives: set `dataDir` in out/config/cells/pipeline-tracker.json" };
  const dataDir = isAbsolute(declared) ? declared : join(ctx.paths.cellRoot, declared);

  const stages = Array.isArray(cfg["stages"]) && (cfg["stages"] as unknown[]).length ? (cfg["stages"] as string[]) : DEFAULT_STAGES;
  // The occasion may name its day (a replay, a test, a catch-up run); otherwise the wall clock.
  const asked = String(ctx.input["today"] ?? "");
  const today = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : localDay(Date.now(), cfg["timezone"]);
  const f = flags(readStore(dataDir), today, {
    coldDays: Number(cfg["coldDays"] ?? 21),
    quietDays: Number(cfg["quietDays"] ?? 90),
    upcomingDays: Number(cfg["upcomingDays"] ?? 7),
    terminalStage: stages[stages.length - 1] ?? "",
  });
  return { output: { ...f, today, hasAny: f.overdue.length + f.stalled.length + f.quiet.length + f.upcoming.length } satisfies CollectOut };
}
