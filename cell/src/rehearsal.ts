// A code path tried on the cases the model has already answered (cases.ts): in a second, and for nothing.
//
// It is the step's code as it stands now, with the settings of today: the question is what tomorrow's run would do. The
// model is not asked, the journal gets no line, and the step writes into a folder that is thrown away. A step that reads
// something else than its message sees that as it is today, not as it was then.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Case } from "./cases.js";
import type { CellManifest, StepDef } from "./manifest.js";
import type { CompareWords } from "./compare.js";
import { judge, type StepContext, type StepFn, type StepResult } from "./steps.js";

export interface Rehearsed {
  at: string;
  runId: string;
  /** "not compared": the answers hold nothing that `compare` could judge */
  said: "agreed" | "differed" | "not sure" | "failed" | "not compared";
  /** the model's answer was one that must not get lost, and the code has given another one (compare.ts) */
  lost?: true;
  note?: string;
}

export interface RehearsalOptions {
  manifest: CellManifest;
  step: StepDef;
  cases: Case[];
  code: StepFn;
  config: Record<string, unknown>;
  paths: StepContext["paths"];
}

/** What the code path gave for one case, against what the model had answered then. */
export function verdictOn(step: StepDef, c: Case, r: StepResult, words?: CompareWords): Omit<Rehearsed, "at" | "runId"> {
  if (r.askModel !== undefined) return { said: "not sure", note: r.askModel };
  if (r.needsHuman) return { said: "differed", note: `the draft gives it to a person: ${r.needsHuman}` };
  const { matched, lost, note } = judge(step, c.output, r.output, words);
  return { said: matched === undefined ? "not compared" : matched ? "agreed" : "differed", ...(lost ? { lost } : {}), ...(note ? { note } : {}) };
}

export async function rehearse(o: RehearsalOptions): Promise<Rehearsed[]> {
  const { step, manifest } = o;
  if (step.once !== undefined) throw new Error(`${manifest.name}/${step.name} acts outside (once), so it cannot be rehearsed`);
  const aside = mkdtempSync(join(tmpdir(), "rehearsal-"));
  const out: Rehearsed[] = [];
  try {
    for (const c of o.cases) {
      const row = ({ note, ...did }: Omit<Rehearsed, "at" | "runId">): void => void out.push({ at: c.at, runId: c.runId, ...did, ...(note ? { note: note.slice(0, 200) } : {}) });
      const ctx: StepContext = {
        runId: `rehearsal:${c.runId}`,
        spent: 0,
        cell: manifest.name,
        workflow: manifest.workflow,
        type: c.type,
        input: c.input,
        state: c.state,
        ...(c.trust ? { trust: c.trust } : {}),
        config: o.config,
        paths: { ...o.paths, cellOut: aside, cellRuns: aside },
      };
      try {
        row(verdictOn(step, c, await o.code(step, ctx)));
      } catch (e) {
        row({ said: "failed", note: e instanceof Error ? e.message : String(e) });
      }
    }
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }
  return out;
}
