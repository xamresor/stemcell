// The letter, out of the facts that the engine has counted.
import type { ReportView, StepContext, StepResult } from "@stem-cell/cell";
import { memoryFile, readMemory, writeMemory } from "./remember.js";
import { letter } from "./words.js";

export default function write(ctx: StepContext): StepResult {
  const view = ctx.state.look as ReportView;
  const { to = "owner", language, timezone } = ctx.config as { to?: string; language?: string; timezone?: string };
  const m = readMemory(ctx.paths.cellOut);
  const key = ctx.messageKey ?? ctx.runId;
  const { subject, text } = letter(view, m.questions, { language, ...(timezone ? { timezone } : {}) });
  writeMemory(ctx.paths.cellOut, { questions: m.questions.filter((q) => !q.missed || q.missed >= view.since), last: { key, since: view.since, until: view.until } });
  return { output: { to, subject, text }, evidence: [memoryFile(ctx.paths.cellOut)] };
}
