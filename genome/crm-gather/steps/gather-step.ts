// step "gather" — read the JSON card store into one CrmState.
//
// In v2 the roots arrived inside the envelope, because the cell had code that assembled the payload
// before calling the step engine. There is no cell code now, so they come from where they belong: the
// deployment's config (`dataDir` and the two thresholds) and layer 2's paths. A cartridge on somebody
// else's machine points `dataDir` at their картотека and nothing is edited.
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { gather, type GatherOptions } from "./gather.js";
import { vocabularyFrom } from "./schema.js";

export default async function gatherStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as { dataDir?: string; coldDays?: number; retentionHorizonDays?: number };
  const declared = cfg.dataDir ?? "data";
  const o: GatherOptions = {
    dataDir: isAbsolute(declared) ? declared : join(ctx.paths.cellRoot, declared),
    nowMs: Date.now(),
    vocabulary: vocabularyFrom(ctx.config),
    ...(cfg.coldDays !== undefined ? { coldDays: cfg.coldDays } : {}),
    ...(cfg.retentionHorizonDays !== undefined ? { retentionHorizonDays: cfg.retentionHorizonDays } : {}),
  };
  return { output: gather(o) };
}
