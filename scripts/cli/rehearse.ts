// `rehearse`: would the draft have given the model's answers? Asked of the cases the worker kept, for nothing.
import type { Medium } from "@stem-cell/medium";
import { casesKept, casesOf } from "../../cell/src/cases.js";
import { makeCodeExecutor } from "../../cell/src/executors.js";
import { rehearse, type Rehearsed } from "../../cell/src/rehearsal.js";
import { usd } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { open } from "./context.js";

const DIFFERENT_SHOWN = 20;

/** Exit code 0 when the draft agrees as often as the policy asks, so a script that edits a draft can stop by it. */
export async function rehearseCmd(m: Medium, args: Args): Promise<number> {
  const [name, stepName] = (args.names[0] ?? "").split("/");
  if (!name || !stepName) throw new Error("stem-cell rehearse <cell>/<step> [--json] — e.g. rehearse lead-triage/judge");
  const cell = await open(name, m);
  const step = cell.manifest.steps.find((s) => s.name === stepName);
  if (!step) throw new Error(`${name} has no step "${stepName}": it has ${cell.manifest.steps.map((s) => s.name).join(", ")}`);
  const cases = casesOf(cell.paths.cellOut, stepName);
  if (!cases.length) {
    console.log(`no cases of ${name}/${stepName} yet — ${casesKept(step) ? "they come with its runs, one for each answer of the model" : 'this step keeps none: "cases = 50" under it in cell.toml changes that'}`);
    return 1;
  }
  const rows = await rehearse({ manifest: cell.manifest, step, cases, code: makeCodeExecutor(cell.paths.cellRoot), config: cell.config, paths: cell.paths });
  const count = (said: Rehearsed["said"]): number => rows.filter((r) => r.said === said).length;
  const agreed = count("agreed");
  const compared = agreed + count("differed") + count("failed");
  const { agreeAt } = cell.policy.codability;
  const enough = compared > 0 && agreed / compared >= agreeAt - 1e-9;
  if (args.has("json")) {
    console.log(JSON.stringify({ cell: name, step: stepName, compared, agreed, enough, cases: rows }, null, 2));
    return enough ? 0 : 1;
  }
  const paid = cases.reduce((sum, c) => sum + (c.costUsd ?? 0), 0);
  console.log(`${name}/${stepName} · ${cases.length} case(s) the model answered, ${cases[0]!.at.slice(0, 10)} to ${cases.at(-1)!.at.slice(0, 10)}${paid ? `, for ${usd(paid)}` : ""} · this costs nothing and writes nothing`);
  for (const said of ["agreed", "differed", "failed", "not sure", "not compared"] as const) {
    if (count(said)) console.log(`  ${said.padEnd(12)} ${count(said)}${said === "not sure" ? "  — the model would still be asked" : ""}`);
  }
  const wrong = rows.filter((r) => r.said === "differed" || r.said === "failed");
  for (const r of wrong.slice(-DIFFERENT_SHOWN)) console.log(`  ✗ ${r.at.slice(0, 16)} ${r.runId}${r.note ? ` — ${r.note}` : ""}`);
  if (wrong.length > DIFFERENT_SHOWN) console.log(`  … and ${wrong.length - DIFFERENT_SHOWN} older ones (--json shows all)`);
  console.log(compared ? `\n${enough ? "✅" : "❌"} ${agreed} of ${compared} compared agree; the policy asks for ${agreeAt * 100}%` : "\n❔ nothing could be compared");
  return enough ? 0 : 1;
}
