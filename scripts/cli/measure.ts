// `measure`: a worker's own past questions put to every model of this machine, and counted (cell/src/measure.ts).
import type { Medium } from "@stem-cell/medium";
import { casesOf } from "../../cell/src/cases.js";
import { ownersModel } from "../../cell/src/config.js";
import { readCorrections } from "../../cell/src/corrections.js";
import { makeCodeExecutor } from "../../cell/src/executors.js";
import { measure, type Measured, type MeasuredModel, type Score } from "../../cell/src/measure.js";
import { priceText, usd } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { INSTANCE, openStep } from "./context.js";
import { goIntoJail, wantsJail } from "./own-process.js";

const USAGE = "stem-cell measure <cell>/<step> [--models a,b] [--cases 10] [--max-usd 1] [--reference <name>] [--answers] [--json]";
/** With fewer questions one answer more or less changes the picture. */
const FEW = 20;
const SHOWN = 600;

const counted = (s: Score): string => (s.compared ? `${s.agreed} of ${s.compared}` : "—");
const seconds = (ms: number | undefined): string => (ms === undefined ? "—" : ms < 10 ? "at once" : `${(ms / 1000).toFixed(1)} s`);

function price(m: MeasuredModel): string {
  if (m.free) return "free";
  const parts = [...(m.usdEach ? [usd(m.usdEach)] : []), ...(m.countedEach ? [`unknown, ${usd(m.countedEach)} counted`] : [])];
  return parts.join(" + ") || (m.onPlan ? "on plan" : "—");
}

/** For "which one is cheaper": what the owner pays for one more answer. An unknown price is never the cheapest. */
const dear = (m: MeasuredModel): number => (m.countedEach ? Infinity : (m.usdEach ?? 0));

function table(rows: string[][]): void {
  const width = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  for (const r of rows) console.log(`  ${r.map((v, i) => v.padEnd(width[i]!)).join("  ").trimEnd()}`);
}

/**
 * The cheapest one that agrees as often as the owner's policy asks of code. The choice stays a person's.
 *
 * One of them is usually compared with its own answers. The first real trial recommended that one: Haiku had agreed
 * with Haiku five times of five (2026-12-23). So it is only the price to beat, and never the advice.
 */
function advice(r: Measured, agreeAt: number, now: string | undefined): string {
  const self = r.models.find((m) => m.self);
  const [best] = r.models
    .filter((m) => m !== self && m.compared && !m.failed && !m.out && m.agreed / m.compared >= agreeAt - 1e-9 && (!self || dear(m) < dear(self)))
    .sort((a, b) => dear(a) - dear(b));
  if (!best) return self ? `no cheaper one answers like ${self.name} as often as the policy asks (${agreeAt * 100}%)` : `none agrees as often as the policy asks (${agreeAt * 100}%)`;
  if (best.name === now) return `${best.name} is the cheapest that agrees often enough, and it is the one this worker asks`;
  return `${best.name} is the cheapest that agrees often enough. To give it to this worker: stem-cell models use ${best.name} --for ${r.cell}`;
}

export async function measureCmd(m: Medium, args: Args): Promise<number> {
  const { cell, step, at } = await openStep(args.names[0], m, USAGE);
  if (wantsJail()) return goIntoJail([cell.manifest.name]);
  const all = m.models?.names() ?? [];
  if (!all.length) throw new Error("this machine has no list of models yet: stem-cell models find");
  const names = args.text("models")?.split(",").map((s) => s.trim()).filter(Boolean) ?? all;
  const contenders = names.map((name) => {
    const port = m.models!.port(name);
    if (!port) throw new Error(`no model "${name}" in the list. It has ${all.join(", ")}`);
    return { name, port };
  });
  const [maxUsd, most] = [args.number("max-usd") ?? 1, args.number("cases") ?? 10];
  if (!maxUsd) throw new Error("--max-usd is what the trial may take, and it has to be above zero");
  if (!Number.isInteger(most) || !most) throw new Error("--cases is how many of the newest questions to ask, 1 or more");
  const reference = args.text("reference");
  const cases = casesOf(cell.paths.cellOut, step.name).slice(-most);
  const json = args.has("json");
  if (!json && cases.length) console.log(`${at} · ${cases.length} question(s) to ${names.join(", ")} · at most ${usd(maxUsd)}\n`);

  const r = await measure({
    manifest: cell.manifest, step, cases, contenders, maxUsd, budget: m.budget, clock: m.clock, journal: m.journal, config: cell.config, paths: cell.paths,
    corrections: () => readCorrections(INSTANCE, cell.manifest.name),
    ...(reference !== undefined ? { reference } : {}),
    ...((step.module ?? step.worker) ? { code: makeCodeExecutor(cell.paths.cellRoot) } : {}),
  });
  if (json) {
    console.log(JSON.stringify(r, null, 2));
    return 0;
  }

  table([
    ["", "agrees", "one answer", "time", ""],
    ...r.models.map((x) => [x.name, counted(x), price(x), seconds(x.ms), [...(x.self ? [x.name === r.reference ? "the measure" : "compared with its own answers"] : []), ...(x.failed ? [`${x.failed} failed`] : []), ...(x.out ? [`left out: ${x.out}`] : [])].join(" · ")]),
    ...(r.code ? [["the code", counted(r.code), "free", "at once", r.code.failed ? `${r.code.failed} failed` : ""]] : []),
    ...(r.then ? [["the answers then", counted(r.then), "", "", ""]] : []),
  ]);
  console.log(`\ncompared with ${r.models.some((x) => x.name === r.reference) ? `what ${r.reference} says now` : r.reference}`);

  r.cases.forEach((c, i) => {
    const wrong = Object.entries(c.answers).filter(([, a]) => a.said === "differed" || a.said === "failed");
    if (!wrong.length && !args.has("answers")) return;
    console.log(`\n${c.at.slice(0, 16)} ${c.runId}`);
    for (const [name, a] of args.has("answers") ? Object.entries(c.answers) : wrong) {
      console.log(`  ${name}: ${a.said}${a.note ? ` — ${a.note}` : ""}${args.has("answers") && a.text ? `\n${a.text.slice(0, SHOWN).replace(/^/gm, "      ")}${a.text.length > SHOWN ? " …" : ""}` : ""}`);
    }
    if (args.has("answers")) console.log(`  then: ${String((cases[i]!.output as { text?: string }).text ?? "").slice(0, SHOWN).replace(/\n/g, "\n      ")}`);
  });

  console.log(`\ntook ${priceText(r.spend) || usd(0)} of the ${usd(maxUsd)}${r.stopped ? `, and stopped: ${r.stopped}` : ""}`);
  if (!step.compare) console.log(`${at} does not say which fields of an answer are the decision ([steps.compare] in its cell.toml), so nothing could be counted. --answers shows the texts side by side`);
  else if (r.models.some((x) => x.compared)) {
    const own = r.models.find((x) => x.self && x.name !== r.reference);
    if (own) console.log(`the answers then are ${own.name}'s own, so this counts who answers like it, not who is right. Look at the ones that differ, or take a stronger one as the measure: --reference <name>`);
    console.log(advice(r, cell.policy.codability.agreeAt, ownersModel(INSTANCE, cell.manifest.name) ?? m.models!.default));
    if (r.cases.length < FEW) console.log(`${r.cases.length} question(s) are few: one answer more or less is ${Math.round(100 / r.cases.length)}% of the count`);
  }
  return 0;
}
