// `learned give` and `learned take`: the code of one step goes from one machine to another (cell/src/skill.ts). Only the
// code goes. The letters it was learned from stay where they are, on both sides.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Medium } from "@stem-cell/medium";
import { fingerprintOf } from "../../cell/src/identity.js";
import { codeFile, codeOf, inWords, learnedOf, purposeOf } from "../../cell/src/learned.js";
import { examineGiven, wordsOfLetters } from "../../cell/src/lesson.js";
import { hiddenIn, readSkill, writeSkill } from "../../cell/src/skill.js";
import type { Args } from "./args.js";
import { person } from "./ask.js";
import { INSTANCE, cellNames, learnable, school } from "./context.js";
import { ownSecret } from "./own-key.js";

const fingerprintIn = (given: string): string => given.match(/.{4}/g)?.join("-") ?? given;

export async function give(m: Medium, args: Args): Promise<number> {
  const { cell, step, at } = learnable(args.names[1], "stem-cell learned give <cell>/<step> [file] [--use N]");
  const l = learnedOf(INSTANCE, cell, step.name);
  const n = args.number("use") ?? l?.use ?? 0;
  const version = l?.versions.find((v) => v.n === n);
  const code = codeOf(INSTANCE, cell, step.name, n);
  if (!version || code === undefined) throw new Error(n ? `${at} has no version ${n}` : `${at} has learned no code yet: stem-cell learn ${at}`);
  if (version.given !== undefined) throw new Error(`version ${n} of ${at} came from another machine (${fingerprintIn(version.given)}): hand on the file you got, with its own signature`);
  const hidden = hiddenIn(code);
  if (hidden) throw new Error(`${hidden}, and nobody takes code that he cannot read. Write it the plain way in ${codeFile(INSTANCE, cell, step.name, n)}`);
  const file = resolve(args.names[2] ?? `${cell}-${step.name}.skill.mjs`);
  if (existsSync(file)) throw new Error(`there is a file ${file} already`);
  const words = wordsOfLetters(school(m), cell, step.name, code);
  if (words.length && !args.has("yes")) {
    const ask = person();
    const question = `Whoever gets this code reads its words. ${words.length === 1 ? "This one stands" : `These ${words.length} stand`} in one single letter of yours, and like a name or a number: is it a rule, or somebody's?\n  ${words.join(", ")}\n`;
    if (!ask) throw new Error(`${question}Give it away all the same with --yes`);
    const yes = await ask.yes(`${question}Give the code away?`, false);
    ask.leave();
    if (!yes) return 1;
  }
  const secret = ownSecret();
  const text = writeSkill({ worker: cell, step: step.name, question: purposeOf(step), exam: version.exam, from: version.from, ...(version.by !== undefined ? { by: version.by } : {}), at: version.at, code }, secret);
  writeFileSync(file, text, { flag: "wx" });
  console.log(`✅ ${file}\n   the code of ${at}, version ${n}, and no letter of yours. It is signed: ${fingerprintOf(readSkill(text).key)}\n   whoever gets it: stem-cell learned take <the file>`);
  return 0;
}

export async function take(m: Medium, args: Args): Promise<number> {
  const file = args.names[1];
  if (!file) throw new Error("stem-cell learned take <file>");
  const s = readSkill(readFileSync(file, "utf8"));
  const at = `${s.worker}/${s.step}`;
  if (!cellNames.includes(s.worker)) throw new Error(`this is code for ${at}, and there is no worker "${s.worker}" here`);
  const { step } = learnable(at, "");
  const hidden = hiddenIn(s.code);
  if (hidden) throw new Error(`it is not taken: ${hidden}, so its reader cannot see what it does`);
  const from = fingerprintOf(s.key);
  console.log(`code for ${at}, signed by ${from} · ${s.by ?? "written by hand"}, ${s.at.slice(0, 10)}, from ${s.from} answers · its giver says: ${inWords(s.exam)}`);
  if (s.question !== purposeOf(step)) console.log("   there the model is asked something else than here, so look closely at what it does with your answers");
  const kept = await examineGiven(school(m), s.worker, s.step, { source: s.code, given: from.replaceAll("-", ""), ...(s.by !== undefined ? { by: s.by } : {}) });
  console.log(`${kept.kept ? "✅" : "❌"} ${at}: ${kept.said}`);
  if (!kept.kept) return 1;
  console.log(
    `   it runs beside the model now, for nothing, as version ${kept.version}. Read it before it may answer: ${codeFile(INSTANCE, s.worker, s.step, kept.version!)}\n` +
      `   let it answer: stem-cell learned ${at} on. Then every way through it and every word of it goes to the model first, until your own answers have proved it, and its answers are labelled as somebody else's`,
  );
  return 0;
}
