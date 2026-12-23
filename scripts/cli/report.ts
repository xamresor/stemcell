// `report`: the owner's report now, in the terminal, and nothing is sent or remembered (genome/owner-report).
import type { Medium } from "@stem-cell/medium";
import { join } from "node:path";
import { loadLayeredConfig, loadPolicy } from "../../cell/src/config.js";
import { reportOf } from "../../cell/src/observe.js";
import { readMemory } from "../../genome/owner-report/steps/remember.js";
import { letter } from "../../genome/owner-report/steps/words.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, isOn, quarantine, requireRegistry, rootOf } from "./context.js";

const DAY = 24 * 3_600_000;
const WORKER = "owner-report";

export function report(m: Medium, args: Args): number {
  const days = args.number("days") ?? 7;
  const now = m.clock.now();
  const policy = loadPolicy(ROOT, INSTANCE);
  const view = reportOf(
    {
      ...{ journal: m.journal, delivery: m.delivery, budget: m.budget, registry: requireRegistry(), nowMs: now, policy, isEnabled: isOn, instanceRoot: INSTANCE },
      school: { orgRoot: ROOT, instanceRoot: INSTANCE, journal: m.journal, policy, quarantine },
    },
    new Date(now - days * DAY).toISOString(),
  );
  if (args.has("json")) {
    console.log(JSON.stringify(view, null, 2));
    return 0;
  }
  const { questions } = readMemory(join(INSTANCE, "out", "cells", WORKER));
  const { language, timezone } = loadLayeredConfig<{ language?: string; timezone?: string }>(ROOT, rootOf(WORKER), {}, { cellName: WORKER, instanceRoot: INSTANCE });
  console.log(letter(view, questions, { language, ...(timezone ? { timezone } : {}) }).text);
  return 0;
}
