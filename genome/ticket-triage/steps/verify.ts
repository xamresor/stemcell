// The "verify" step — deterministic, zero LLM (born terminally differentiated, executor "code").
// Deep checks over what evidence-existence already guarantees: deliverables are non-trivial, carry
// the ticket's frontmatter, and contain no unfilled template stubs. Suspicion -> NeedsHuman.
//
// It also reads a STRUCTURED field the draft step is instructed to write — description.md's
// frontmatter `clarity: clear|unclear` and `open_questions: [...]` — and turns "the ticket itself
// is unclear" into a checkable fact on disk, the same way missing/hollow files already are. This is
// what makes "flag the ones that are unclear" (TASK.md) structural rather than a claim the model
// could make and the chassis could not check (invariant 4 — evidence wins, extended to structured
// LLM output per docs/SECURITY.md §10: validated before anything acts on it).
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";

/** The three documents this cell exists to produce. The prompt names them; this checks them. */
export const REQUIRED_DELIVERABLES = ["description.md", "technical-plan.md", "reasoning.md"] as const;

const MIN_BYTES = 150;
const STUBS = [/\bTODO\b/, /\bTBD\b/, /\{\{[^}]+\}\}/, /lorem ipsum/i];

function frontmatter(text: string): string {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  return m ? m[1]! : "";
}

/** Tolerant reader for the two fields the draft prompt is told to write. Not a YAML parser — a
 *  couple of regexes over a frontmatter block this cell itself dictated the shape of. */
function readTriageFields(fm: string): { clarity: string | null; openQuestions: number } {
  const clarityMatch = /clarity:\s*["']?(clear|unclear)["']?/i.exec(fm);
  const clarity = clarityMatch ? clarityMatch[1]!.toLowerCase() : null;
  const oqMatch = /open_questions:\s*(\[[^\]]*\]|\n(?:[ \t]*-.*\n?)*)/i.exec(fm + "\n");
  let openQuestions = 0;
  if (oqMatch) {
    const block = oqMatch[1]!;
    if (block.trim().startsWith("[")) {
      const inner = block.trim().slice(1, -1).trim();
      openQuestions = inner.length ? inner.split(",").filter((s) => s.trim().length).length : 0;
    } else {
      openQuestions = (block.match(/^[ \t]*-\s*\S/gm) ?? []).length;
    }
  }
  return { clarity, openQuestions };
}

export default async function verify(ctx: StepContext): Promise<StepResult> {
  const id = String(ctx.input.id ?? "").trim();
  // where the prompt was told to write, derived the same way here rather than passed in an envelope
  const outDir = join(ctx.paths.cellOut, id);
  const problems: string[] = [];
  const files: Record<string, number> = {};
  let descriptionText = "";

  for (const name of REQUIRED_DELIVERABLES) {
    const path = join(outDir, name);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      // The claim and the disk disagree. Evidence wins, and naming the missing file beats an ENOENT.
      problems.push(`${name}: was never written`);
      continue;
    }
    files[name] = size;
    if (size < MIN_BYTES) problems.push(`${name}: suspiciously small (${size} bytes)`);
    const text = readFileSync(path, "utf8");
    if (name === "description.md") descriptionText = text;
    if (!text.includes(id)) problems.push(`${name}: does not mention the ticket ${id}`);
    if (!/^---\n/.test(text)) problems.push(`${name}: missing YAML frontmatter`);
    for (const stub of STUBS) if (stub.test(text)) problems.push(`${name}: unfilled stub ${stub}`);
  }
  // needsHuman rather than a throw: the same contract a worker has, and the reason survives into the
  // human inbox instead of being smuggled out as a deliberately missing file.
  if (problems.length) return { needsHuman: `deliverables fail deterministic checks: ${problems.join("; ")}` };

  const fm = frontmatter(descriptionText);
  const { clarity, openQuestions } = readTriageFields(fm);
  if (clarity === null) return { needsHuman: "description.md frontmatter is missing clarity: clear|unclear" };
  if (clarity === "unclear" || openQuestions > 0) {
    return {
      needsHuman:
        clarity === "unclear"
          ? `ticket ${id} flagged unclear by the draft step — needs a human answer before a spec can be trusted`
          : `ticket ${id} has ${openQuestions} open question(s) recorded in description.md — needs a human answer`,
    };
  }

  return {
    output: { verified: Object.keys(files), bytes: files, clarity, id },
    evidence: REQUIRED_DELIVERABLES.map((n) => join(outDir, n)),
  };
}
