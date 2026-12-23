// `rehearse`: would the draft have given the model's answers? Asked of the cases the worker kept, for nothing.
import type { Medium } from "@stem-cell/medium";
import { casesKept, casesOf, type Case } from "../../cell/src/cases.js";
import { makeCodeExecutor } from "../../cell/src/executors.js";
import { learnedOf, type Learned } from "../../cell/src/learned.js";
import { rehearseVersion } from "../../cell/src/lesson.js";
import type { StepDef } from "../../cell/src/manifest.js";
import { rehearse, type Rehearsed } from "../../cell/src/rehearsal.js";
import type { Cell } from "../../cell/src/runtime.js";
import { usd } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { INSTANCE, openStep, school } from "./context.js";
import { goIntoJail, wantsJail } from "./own-process.js";

const DIFFERENT_SHOWN = 20;

/** The worker's own draft, or a version that was learned. Without a draft it is the one in use. */
async function tryIt(m: Medium, cell: Cell, step: StepDef, cases: Case[], asked: number | undefined): Promise<{ rows: Rehearsed[]; version?: Learned["versions"][number] }> {
  const at = `${cell.manifest.name}/${step.name}`;
  const own = step.module !== undefined || step.worker !== undefined;
  const learned = learnedOf(INSTANCE, cell.manifest.name, step.name);
  const n = asked ?? (own ? 0 : (learned?.use ?? 0));
  if (n === 0) {
    if (!own) throw new Error(`${at} has no code to try: write a draft (module or worker beside the prompt), or let one be learned: stem-cell learn ${at}`);
    return { rows: await rehearse({ manifest: cell.manifest, step, cases, code: makeCodeExecutor(cell.paths.cellRoot), config: cell.config, paths: cell.paths }) };
  }
  const rows = await rehearseVersion(school(m), cell.manifest.name, step.name, n);
  const version = learned?.versions.find((v) => v.n === n);
  return { rows, ...(version ? { version } : {}) };
}

/** It was written from the older answers, so only the newer ones say what it is worth. */
function worthOf({ n, at }: Learned["versions"][number], rows: Rehearsed[], { state, since, use }: Learned): string {
  if (state === "on" && use === n) return `version ${n} answers here since ${since.slice(0, 10)}, so the model has been asked only what it was not sure of, and for the checks`;
  const later = rows.filter((r) => r.at > at);
  const [right, wrong] = [later.filter((r) => r.said === "agreed").length, later.filter((r) => r.said === "differed" || r.said === "failed").length];
  return `version ${n} is of ${at.slice(0, 10)}. ${later.length ? `Of the ${later.length} answers since then: ${right} agreed, ${wrong} differed, ${later.length - right - wrong} left to the model` : "All of these answers are older than it, and it was written from most of them"}`;
}

/** Exit code 0 when the draft agrees as often as the policy asks, so a script that edits a draft can stop by it. */
export async function rehearseCmd(m: Medium, args: Args): Promise<number> {
  const { cell, step, at } = await openStep(args.names[0], m, "stem-cell rehearse <cell>/<step> [--json] — e.g. rehearse lead-triage/judge");
  if (wantsJail()) return goIntoJail([cell.manifest.name]); // the draft is code that nobody has tried yet
  const cases = casesOf(cell.paths.cellOut, step.name);
  if (!cases.length) {
    console.log(`no cases of ${at} yet — ${casesKept(step) ? "they come with its runs, one for each answer of the model" : 'this step keeps none: "cases = 50" under it in cell.toml changes that'}`);
    return 1;
  }
  const { rows, version } = await tryIt(m, cell, step, cases, args.number("use"));
  const count = (said: Rehearsed["said"]): number => rows.filter((r) => r.said === said).length;
  const agreed = count("agreed");
  const compared = agreed + count("differed") + count("failed");
  const { agreeAt } = cell.policy.codability;
  const enough = compared > 0 && agreed / compared >= agreeAt - 1e-9;
  if (args.has("json")) {
    console.log(JSON.stringify({ cell: cell.manifest.name, step: step.name, compared, agreed, enough, cases: rows }, null, 2));
    return enough ? 0 : 1;
  }
  const paid = cases.reduce((sum, c) => sum + (c.costUsd ?? 0), 0);
  console.log(`${at} · ${cases.length} case(s) the model answered, ${cases[0]!.at.slice(0, 10)} to ${cases.at(-1)!.at.slice(0, 10)}${paid ? `, for ${usd(paid)}` : ""} · this costs nothing and writes nothing`);
  for (const said of ["agreed", "differed", "failed", "not sure", "not compared"] as const) {
    if (count(said)) console.log(`  ${said.padEnd(12)} ${count(said)}${said === "not sure" ? "  — the model would still be asked" : ""}`);
  }
  if (version) console.log(`  ${worthOf(version, rows, learnedOf(INSTANCE, cell.manifest.name, step.name)!)}`);
  const wrong = rows.filter((r) => r.said === "differed" || r.said === "failed");
  for (const r of wrong.slice(-DIFFERENT_SHOWN)) console.log(`  ✗ ${r.at.slice(0, 16)} ${r.runId}${r.note ? ` — ${r.note}` : ""}`);
  if (wrong.length > DIFFERENT_SHOWN) console.log(`  … and ${wrong.length - DIFFERENT_SHOWN} older ones (--json shows all)`);
  console.log(compared ? `\n${enough ? "✅" : "❌"} ${agreed} of ${compared} compared agree; the policy asks for ${agreeAt * 100}%` : "\n❔ nothing could be compared");
  return enough ? 0 : 1;
}
