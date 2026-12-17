// The "verify" step — deterministic, zero LLM (born terminally differentiated, executor "code").
// Deep checks over what evidence-existence already guarantees: deliverables are non-trivial,
// carry the task's frontmatter, and contain no unfilled template stubs. Suspicion → NeedsHuman.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";

/** The four documents this cell exists to produce. The prompt names them; this checks them. */
export const REQUIRED_DELIVERABLES = ["description.md", "plan.md", "technical-plan.md", "reasoning.md"] as const;

const MIN_BYTES = 200;
const STUBS = [/\bTODO\b/, /\bTBD\b/, /\{\{[^}]+\}\}/, /lorem ipsum/i];

export default async function verify(ctx: StepContext): Promise<StepResult> {
  const key = String(ctx.input.key ?? "").trim();
  // where the prompt was told to write, derived the same way here rather than passed in an envelope
  const outDir = join(ctx.paths.cellOut, key);
  const problems: string[] = [];
  const files: Record<string, number> = {};

  for (const name of REQUIRED_DELIVERABLES) {
    const path = join(outDir, name);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      // The model claimed and the disk disagrees. Evidence wins, and saying which file is missing is
      // more useful than a stack trace about ENOENT.
      problems.push(`${name}: was never written`);
      continue;
    }
    files[name] = size;
    if (size < MIN_BYTES) problems.push(`${name}: suspiciously small (${size} bytes)`);
    const text = readFileSync(path, "utf8");
    if (!text.includes(key)) problems.push(`${name}: does not mention the task ${key}`);
    if (!/^---\n/.test(text)) problems.push(`${name}: missing YAML frontmatter`);
    for (const stub of STUBS) if (stub.test(text)) problems.push(`${name}: unfilled stub ${stub}`);
  }
  // needsHuman rather than a throw: the same contract a worker has, and the reason survives into the
  // human inbox instead of being smuggled out as a deliberately missing file.
  if (problems.length) return { needsHuman: `deliverables fail deterministic checks: ${problems.join("; ")}` };
  return { output: { verified: Object.keys(files), bytes: files, key }, evidence: REQUIRED_DELIVERABLES.map((n) => join(outDir, n)) };
}
