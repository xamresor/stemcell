// `learn` and `learned`: the code that this machine has written out of its models' answers (cell/src/learned.ts). What
// step-smith and step-switch do by themselves, a person can do here, and see what they did.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadJson, saveJson, type Medium } from "@stem-cell/medium";
import { bringAnswers } from "../../cell/src/brought.js";
import { codeFile, codeOf, inVain, inWords, learnedOf, openLinesOf, refusedFile, type Back, type Learned } from "../../cell/src/learned.js";
import { letAnswer, standingOf, type CodeStanding } from "../../cell/src/lesson.js";
import { asksModel } from "../../cell/src/manifest.js";
import { deepMerge, goalOf, loadPolicy, readGoal } from "../../cell/src/config.js";
import { usd } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, cellNames, isOn, learnable, open, quarantine, stepsOf } from "./context.js";
import { forgetForeign, goIntoJail, wantsJail } from "./own-process.js";
import { give, take } from "./skill.js";
import { ORGANISM, cellFile, tellTheRunning, turnOn } from "./switch.js";

const SMITH = "step-smith";
const SWITCH = "step-switch";
const percent = (share: number): string => `${Math.round(share * 100)}%`;

const standing = (m: Medium, cell: string, step: string): CodeStanding | undefined =>
  standingOf({ orgRoot: ROOT, instanceRoot: INSTANCE, journal: m.journal, policy: loadPolicy(ROOT, INSTANCE), quarantine }, cell, step);

const BACK: Record<Back, string> = { differs: "it had begun to differ", question: "the model is asked something else now", goal: "its goal is higher now" };

/** What there is to learn from since the last try, or why there will be no other. */
const nextTry = (s: CodeStanding): string =>
  s.covered
    ? "nothing is left to write"
    : s.givenUp
      ? `given up: ${inVain(s.misses!)}`
      : `${s.runs} answer(s) of the model${s.usd ? ` for ${usd(s.usd)}` : ""}${s.tried !== undefined ? " since the last try" : ""}, and a try is due after every ${s.goal.every}`;

/** "beside the model, version 2: right in 31 of 33, and the goal is 95% of 50; 34% of the model's answers in its last runs" */
function inOneLine(l: Learned | undefined, s: CodeStanding): string {
  if (!l || (l.use === 0 && l.state === "trying")) return `${s.now !== undefined ? `its worker's own draft gives ${percent(s.now)} of the answers` : "no code yet"} · ${nextTry(s)}${l?.tried ? `. The last one: ${l.tried.said}` : ""}`;
  const who = l.use ? `version ${l.use}` : "its worker's own draft";
  if (l.state === "off") return `off: the owner has said no to code here (${l.since.slice(0, 10)})`;
  const shown = s.checked.judged ? `right in ${s.checked.matched} of ${s.checked.judged}${s.checked.exam ? ` (${s.checked.exam} of them at its exam)` : ""}${s.checked.lost ? `, ${s.checked.lost} of the others must not get lost` : ""}` : l.use ? `${inWords(l.versions.find((v) => v.n === l.use)!.exam)} at its exam` : "not compared yet";
  const how = `${who}: ${shown}, and the goal is ${s.goal.goal}% of ${s.goal.sample}${s.now !== undefined ? `; ${percent(s.now)} of the model's answers in its last runs` : ""}; ${nextTry(s)}`;
  if (l.state === "trying") return `beside the model, ${how}`;
  return s.back ? `beside the model again (${BACK[s.back]}), ${how}` : `answers since ${l.since.slice(0, 10)}, ${how}`;
}

const NUMBERS = "[<worker>] --goal 95 --sample 50 --every 20 --tries 5";

/**
 * What is good enough before code may answer, and how often it is written anew until then, for one worker or for all of
 * them. The owner says it once and is not asked again.
 */
function setGoal(args: Args): number {
  const [target, ...more] = args.names;
  if (more.length) throw new Error(`stem-cell learned ${NUMBERS}`);
  const cell = target?.split("/")[0];
  if (cell !== undefined && !cellNames.includes(cell)) throw new Error(`there is no worker "${cell}"`);
  const learned = readGoal({ goal: args.number("goal"), sample: args.number("sample"), every: args.number("every"), tries: args.number("tries") }, "stem-cell");
  const file = cell === undefined ? ORGANISM : cellFile(cell);
  saveJson(file, deepMerge(loadJson<Record<string, unknown>>(file, {}), { learned }));
  tellTheRunning();
  const { goal, sample, every, tries } = goalOf(ROOT, INSTANCE, cell ?? "");
  console.log(`✅ ${cell ?? "every worker here"}: code answers alone once ${goal}% of its last ${sample} answers are the model's as well. Until then the model checks each of them`);
  console.log(`   After every ${every} answers of the model it is written anew, until it gives them all or ${inVain(tries)}`);
  if (!isOn(SMITH) || !isOn(SWITCH)) console.log(`· nobody does that here yet: stem-cell on ${[SMITH, SWITCH].filter((w) => !isOn(w)).join(" && stem-cell on ")}`);
  return 0;
}

/** The answers in a file become examples like the ones that were given here. Says what came of it, and whether there was any. */
function bring(cell: string, step: string, at: string, file: string): boolean {
  if (!existsSync(file)) throw new Error(`there is no file ${file}`);
  const { kept, known, over, useless } = bringAnswers({ orgRoot: ROOT, instanceRoot: INSTANCE, now: Date.now }, cell, step, readFileSync(file, "utf8"));
  const rest = [...(known ? [`${known} were here already`] : []), ...(over ? [`${over} older ones found no room`] : [])].join(", ");
  console.log(`${kept || known ? "✅" : "❌"} ${at}: ${kept} answer(s) from ${file} are kept now${rest ? `; ${rest}` : ""}`);
  for (const { line, why } of useless.slice(0, 5)) console.log(`    line ${line} is no use: ${why}`);
  if (useless.length > 5) console.log(`    and ${useless.length - 5} more`);
  return kept + known > 0;
}

/** Runs step-smith on one step now, whatever the nurse thinks of the time. */
export async function learn(m: Medium, args: Args): Promise<number> {
  const { cell, step, at } = learnable(args.names[0], "stem-cell learn <cell>/<step> [--from answers.jsonl] — write code for this step from what its model has answered");
  const from = args.text("from");
  if (from !== undefined && !bring(cell, step.name, at, from)) return 1;
  if (!isOn(SMITH)) {
    if (!(await turnOn(SMITH, m, { allow: args.list("allow") }))) return 1;
    tellTheRunning();
  }
  if (wantsJail()) return goIntoJail([SMITH], ["learn", at]); // the file is kept by now, and nobody finds it in there
  forgetForeign([SMITH]);
  const before = learnedOf(INSTANCE, cell, step.name)?.use ?? 0;
  const receipt = await (await open(SMITH, m)).invoke({ cell, step: step.name }, { idempotencyKey: `cli:learn:${at}:${Date.now()}` });
  if (receipt.status !== "ok") {
    console.log(`❌ ${at}: ${receipt.error ?? receipt.status}`);
    return 1;
  }
  const l = learnedOf(INSTANCE, cell, step.name)!;
  const better = l.use > before;
  console.log(`${better ? "✅" : "·"} ${at}: ${l.tried!.said}${receipt.costUsd ? ` · ${usd(receipt.costUsd)}` : ""}`);
  const refused = refusedFile(INSTANCE, cell, step.name);
  if (better) console.log(`    read it: ${codeFile(INSTANCE, cell, step.name, l.use)}\n    let it answer: stem-cell learned ${at} on`);
  else if (existsSync(refused)) console.log(`    what was written: ${refused}`);
  return 0;
}

export async function learned(m: Medium, args: Args): Promise<number> {
  const [target, to] = args.names;
  if (["goal", "sample", "every", "tries"].some((name) => args.text(name) !== undefined)) return setGoal(args);
  if (!target) return list(m);
  if (target === "give") return give(m, args);
  if (target === "take") return take(m, args);
  const { cell, step, at } = learnable(target, "stem-cell learned [<cell>/<step> [on|off|try] [--use N]] | [<worker>] --goal 95 --sample 50 --every 20 --tries 5 | give <cell>/<step> [file] | take <file>");
  if (to !== undefined) {
    const state = ({ on: "on", off: "off", try: "trying" } as const)[to];
    if (!state) throw new Error(`stem-cell learned ${at} on | off | try, and not "${to}"`);
    const use = args.number("use");
    const l = letAnswer({ orgRoot: ROOT, instanceRoot: INSTANCE, quarantine, now: Date.now }, cell, step.name, { state, ...(use !== undefined ? { use } : {}) });
    console.log(`✅ ${at}: ${inOneLine(l, standing(m, cell, step.name)!)}`);
    return 0;
  }
  const l = learnedOf(INSTANCE, cell, step.name);
  const s = standing(m, cell, step.name)!;
  console.log(`${at}: ${inOneLine(l, s)}`);
  for (const v of l?.versions ?? []) {
    const whose = v.given === undefined ? `from ${v.from} answers` : `given by the machine ${v.given}`;
    console.log(`  ${v.n === l!.use ? "→" : " "} version ${v.n} · ${v.at.slice(0, 10)} · ${v.by ?? "written by hand"} · ${whose} · exam ${inWords(v.exam)}${v.single?.length ? ` · words of one single letter: ${v.single.join(", ")}` : ""}`);
  }
  if (l?.tried) console.log(`  last try ${l.tried.at.slice(0, 16)}: ${l.tried.said}`);
  const source = codeOf(INSTANCE, cell, step.name, l?.use ?? 0);
  if (source === undefined) return 0;
  const open = new Set(openLinesOf(join(INSTANCE, "out", "cells", cell), step.name, l!.use, source, loadPolicy(ROOT, INSTANCE).codability.wayAt));
  console.log(`\n${open.size ? "? = no answer of yours has proved this line yet, so a question that comes here goes to the model\n\n" : ""}${source.trimEnd().split("\n").map((line, i) => (open.size ? `${open.has(i + 1) ? "?" : " "} ${line}` : line)).join("\n")}\n`);
  return 0;
}

function list(m: Medium): number {
  const rows = cellNames.filter(isOn).flatMap((cell) =>
    stepsOf(cell).filter(asksModel).flatMap((step) => {
      const s = standing(m, cell, step.name);
      return s ? [{ at: `${cell}/${step.name}`, l: learnedOf(INSTANCE, cell, step.name), s }] : [];
    }),
  );
  if (!rows.length) console.log("no worker that is on here has a step that could become code");
  const width = Math.max(0, ...rows.map((r) => r.at.length));
  for (const { at, l, s } of rows) console.log(`  ${at.padEnd(width)}  ${inOneLine(l, s)}`);
  console.log(
    isOn(SMITH)
      ? `\n${SMITH} writes the code when there are answers enough for the next try; stem-cell learn <cell>/<step> does it now`
      : `\nnobody writes code here: stem-cell on ${SMITH}, or stem-cell learn <cell>/<step> for one step`,
  );
  console.log(isOn(SWITCH) ? `${SWITCH} asks you before it lets code answer, or does it by itself where you have set the goal: stem-cell learned <worker> --goal 95 --sample 50` : `who may answer is said by hand: stem-cell learned <cell>/<step> on, or stem-cell on ${SWITCH}, and you are asked`);
  return 0;
}
