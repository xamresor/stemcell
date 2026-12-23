// `learn` and `learned`: the code that this machine has written out of its models' answers (cell/src/learned.ts). What
// step-smith and step-switch do by themselves, a person can do here, and see what they did.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Medium } from "@stem-cell/medium";
import { codeFile, codeOf, inWords, learnedOf, openLinesOf, refusedFile, type Learned } from "../../cell/src/learned.js";
import { letAnswer, standingOf, type CodeStanding } from "../../cell/src/lesson.js";
import { asksModel } from "../../cell/src/manifest.js";
import { loadPolicy } from "../../cell/src/config.js";
import { usd } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, cellNames, isOn, learnable, open, quarantine, stepsOf } from "./context.js";
import { forgetForeign, goIntoJail, wantsJail } from "./own-process.js";
import { give, take } from "./skill.js";
import { tellTheRunning, turnOn } from "./switch.js";

const SMITH = "step-smith";
const SWITCH = "step-switch";
const percent = (share: number): string => `${Math.round(share * 100)}%`;

const standing = (m: Medium, cell: string, step: string): CodeStanding | undefined =>
  standingOf({ orgRoot: ROOT, instanceRoot: INSTANCE, journal: m.journal, policy: loadPolicy(ROOT, INSTANCE), quarantine }, cell, step);

/** "answers, version 2: 96% of the model's answers in the last runs" */
function inOneLine(l: Learned | undefined, s: CodeStanding): string {
  const paid = `${s.runs} run(s)${s.usd ? ` for ${usd(s.usd)}` : ""}`;
  if (!l || (l.use === 0 && l.state === "trying")) return `${s.now !== undefined ? `its worker's own draft gives ${percent(s.now)} of the answers · ` : "no code yet · "}${s.examples} answer(s) kept, ${paid}${l?.tried ? ` since the last try: ${l.tried.said}` : ""}`;
  const who = l.use ? `version ${l.use}` : "its worker's own draft";
  if (l.state === "off") return `off: the owner has said no to code here (${l.since.slice(0, 10)})`;
  const how = s.now !== undefined ? `, ${percent(s.now)} of the model's answers in its last runs` : l.use ? `, ${inWords(l.versions.find((v) => v.n === l.use)!.exam)} at its exam` : "";
  if (l.state === "trying") return `beside the model, ${who}${how}`;
  return s.back ? `beside the model again, ${who}: it had begun to differ${how}` : `answers since ${l.since.slice(0, 10)}, ${who}${how}`;
}

/** Runs step-smith on one step now, whatever the nurse thinks of the time. */
export async function learn(m: Medium, args: Args): Promise<number> {
  const { cell, step, at } = learnable(args.names[0], "stem-cell learn <cell>/<step> — write code for this step from what its model has answered");
  if (!isOn(SMITH)) {
    if (!(await turnOn(SMITH, m, { allow: args.list("allow") }))) return 1;
    tellTheRunning();
  }
  if (wantsJail()) return goIntoJail([SMITH]);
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
  if (!target) return list(m);
  if (target === "give") return give(m, args);
  if (target === "take") return take(m, args);
  const { cell, step, at } = learnable(target, "stem-cell learned [<cell>/<step> [on|off|try] [--use N]] | give <cell>/<step> [file] | take <file>");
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
      ? `\n${SMITH} writes the code when it is time; stem-cell learn <cell>/<step> does it now`
      : `\nnobody writes code here: stem-cell on ${SMITH}, or stem-cell learn <cell>/<step> for one step`,
  );
  console.log(isOn(SWITCH) ? `${SWITCH} asks you before it lets code answer` : `who may answer is said by hand: stem-cell learned <cell>/<step> on, or stem-cell on ${SWITCH}, and you are asked`);
  return 0;
}
