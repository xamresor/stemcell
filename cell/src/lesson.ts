// How code is learned from a model's answers: what its writer gets to read, the exam, and what is kept.
//
// WHY (2026-12-23). Whoever writes code from examples writes it for these examples, and says that it works. So every third
// answer is put aside: the writer is never told about it, and the new code is judged by it. The engine holds the exam, not
// the worker that asks for one, and code without an exam cannot be kept at all.
//
// The writer is a model, and the letters go to it once more. They may only go where they have been already: to a model of
// the same maker, or to one on this machine.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JournalPort, PurePort, StepEvent } from "@stem-cell/medium";
import type { Quarantine } from "./canary.js";
import { casesOf, countCases, type Case } from "./cases.js";
import { recordsOf, type CompareSpec, type CompareWords } from "./compare.js";
import { DEFAULT_GOAL, goalOf, loadLayeredConfig, type Goal, type Policy } from "./config.js";
import { readCorrections, whatIsCorrected, withCorrections } from "./corrections.js";
import { makeCodeExecutor } from "./executors.js";
import { cellRootOf } from "./genomes.js";
import { codeOf, countsSince, examThatCounts, fingerprint, given, inWords, keepVersion, learnedOf, markedOf, missesOf, noteTry, notLearnable, onProvedWays, switchTo, tryOn, whyBack, type Back, type Code, type Learned, type Marks, type Tried } from "./learned.js";
import { loadManifest, type CellManifest, type StepDef } from "./manifest.js";
import { askedModel, isFresh, priceOfAnswer, shadowEvidence, type ShadowEvidence } from "./projections.js";
import { rehearse, type Rehearsed } from "./rehearsal.js";
import { hideSecrets } from "./secrets.js";
import type { StepContext } from "./steps.js";
import { plain, wordsIn } from "./ways.js";

/** Whose model somebody is: the same maker has seen the letters already, and an own one keeps them here. */
export interface Asked {
  provider?: string;
  own?: boolean;
}

export interface SchoolDeps {
  orgRoot: string;
  instanceRoot: string;
  journal: JournalPort;
  policy: Policy;
  pure?: PurePort;
  quarantine?: Quarantine;
  now: () => number;
  /** the model of the worker that learns, and the model of any other one */
  mine?: Asked;
  modelOf: (cell: string) => Asked | undefined;
}

/** The step in question with everything that is known about it. */
interface Pupil {
  manifest: CellManifest;
  step: StepDef;
  config: Record<string, unknown>;
  paths: StepContext["paths"];
  question: string;
  learned?: Learned;
  cases: Case[];
  /** how many answers there are, also those that this writer may not see */
  kept: number;
}

/** One answer in three is for the exam. It stays there for good, so no later writer ever sees it. */
export const isForExam = (c: Pick<Case, "runId">): boolean => createHash("sha256").update(c.runId).digest().readUInt32BE(0) % 3 === 0;

type Roots = Pick<SchoolDeps, "orgRoot" | "instanceRoot">;
const configOf = (d: Roots, cell: string, cellRoot: string): Record<string, unknown> => loadLayeredConfig<Record<string, unknown>>(d.orgRoot, cellRoot, {}, { cellName: cell, instanceRoot: d.instanceRoot });
const questionOf = (d: Roots, cell: string, step: StepDef, config: Record<string, unknown>): string => fingerprint(step, config, whatIsCorrected(d.instanceRoot, cell));

export function pupilOf(d: Roots, cell: string, stepName: string): Pupil {
  const cellRoot = cellRootOf(d.orgRoot, d.instanceRoot, cell);
  if (!cell || !existsSync(join(cellRoot, "cell.toml"))) throw new Error(`there is no worker "${cell}"`);
  const manifest = loadManifest(join(cellRoot, "cell.toml"));
  const step = manifest.steps.find((s) => s.name === stepName);
  if (!step) throw new Error(`${cell} has no step "${stepName}"`);
  const config = configOf(d, cell, cellRoot);
  const paths = { cellRoot, instanceRoot: d.instanceRoot, cellOut: join(d.instanceRoot, "out", "cells", cell), cellRuns: join(d.instanceRoot, "runs", cell) };
  const learned = learnedOf(d.instanceRoot, cell, stepName);
  const cases = casesOf(paths.cellOut, stepName);
  return {
    manifest,
    step,
    config,
    paths,
    question: questionOf(d, cell, step, config),
    ...(learned ? { learned } : {}),
    cases,
    kept: cases.length,
  };
}

/** The decision in an answer, as text, so that equal ones can be counted. */
const decisionIn = (step: StepDef, answer: unknown): string => {
  const { compare } = step;
  if (!compare) return typeof answer === "object" && answer !== null && "text" in answer ? String(answer.text).trim() : JSON.stringify(answer);
  return JSON.stringify(recordsOf(answer, compare.format).map((r) => compare.equal.map((f) => f.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], r))));
};

export interface Lesson {
  /** why there is nothing to learn here now; everything else is empty then */
  nothing?: string;
  /** what the model is asked, with names in place of the values */
  question: string;
  /** which part of the answer has to be right */
  decision: string;
  examples: string;
  /** how many examples are shown; 0 = do not ask a model to write anything */
  shown: number;
  exam: number;
  /** the code in use, and how it does with the examples */
  now: string;
}

/** All the examples together, and one of them. A question that is longer is shown with a hole in its middle. */
const MAX_LESSON = 120_000;
const MAX_EXAMPLE = 12_000;

const cut = (text: string, most: number): string => (text.length <= most ? text : `${text.slice(0, most / 2)} …(${text.length - most} characters are left out here)… ${text.slice(-most / 2)}`);

const example = (p: Pupil, c: Case, n: number): string => {
  const answer = (c.output as { text?: string } | undefined)?.text ?? JSON.stringify(c.output);
  return hideSecrets(`--- example ${n}\nGIVEN: ${cut(JSON.stringify(given(p.step, { input: c.input, state: c.state, config: p.config })), MAX_EXAMPLE)}\nANSWER: ${cut(answer, MAX_EXAMPLE)}`);
};

/** The newest ones, but from every kind of decision in turn: an answer that was given only twice has to be among them. */
function chosen(p: Pupil, cases: Case[]): Case[] {
  const kinds = new Map<string, Case[]>();
  for (const c of [...cases].reverse()) {
    const kind = decisionIn(p.step, c.output);
    kinds.set(kind, [...(kinds.get(kind) ?? []), c]);
  }
  const inTurn: Case[] = [];
  for (let i = 0; inTurn.length < cases.length; i++) for (const kind of kinds.values()) if (kind[i]) inTurn.push(kind[i]!);
  let room = MAX_LESSON;
  return inTurn.filter((c) => (room -= example(p, c, 0).length) >= 0).sort((a, b) => (a.at < b.at ? -1 : 1));
}

/** `missed`: that says something about the step, and it is a try like any other. The rest will be different tomorrow, or somewhere else. */
function whyNothing(d: SchoolDeps, p: Pupil): { said: string; missed?: true } | undefined {
  const at = `${p.manifest.name}/${p.step.name}`;
  const never = notLearnable(p.step);
  if (never) return { said: `${at} cannot become code: ${never}` };
  if (!d.pure) return { said: "code that a model wrote is run only in a jail, and this process has none" };
  const { mine } = d;
  const theirs = d.modelOf(p.manifest.name);
  const seen = (c: Case): boolean => mine?.own === true || (mine?.provider !== undefined && (c.provider ?? theirs?.provider) === mine.provider);
  const unseen = p.cases.filter((c) => !seen(c)).length;
  p.cases = p.cases.filter(seen);
  const hidden = p.cases.filter(isForExam).length;
  if (hidden < 1 || p.cases.length - hidden < 2) {
    const elsewhere = unseen ? `; ${unseen} more went to a model of somebody else, and they are not shown to ${mine?.provider ?? "this one"}` : "";
    return { said: `${at} has ${p.cases.length} kept answer(s), and that is too few to write from and to examine with${elsewhere}` };
  }
  const kinds = new Set(p.cases.map((c) => decisionIn(p.step, c.output))).size;
  if (!p.step.compare && kinds > p.cases.length / 2) return { said: `${at} gives a new text almost every time (${kinds} different ones in ${p.cases.length}). If one field of it is the decision, name it under [steps.compare]`, missed: true };
  return undefined;
}

const SHAPE = {
  json: "The answer is one JSON object.",
  jsonl: "The answer is one JSON object for each record of the question, in their order: return them as an array.",
  text: "The answer is a text: return the very same words.",
};

/** What the writer of the code gets to read. It hears that there is an exam, and never what is in it. */
export async function lessonFor(d: SchoolDeps, cell: string, step: string): Promise<Lesson> {
  const p = pupilOf(d, cell, step);
  const nothing = whyNothing(d, p);
  if (nothing) return { nothing: nothing.said, question: "", decision: "", examples: "", shown: 0, exam: 0, now: "" };
  const shown = chosen(p, p.cases.filter((c) => !isForExam(c)));
  const { compare } = p.step;
  const inUse = codeInUse(d, p);
  // what somebody else has written is read by the owner, and not by the model that writes for this machine
  const source = inUse?.given === undefined ? inUse?.source : undefined;
  const mistakes = source === undefined ? undefined : mistakesOf(await tryOn(d.pure!, { source }, p.step, shown, p.config, NAMES));
  return {
    question: hideSecrets(withCorrections(p.step.prompt!, readCorrections(d.instanceRoot, cell).lines)),
    decision: compare ? `${SHAPE[compare.format]} These fields are the decision and have to be right: ${compare.equal.join(", ")}.${compare.key ? ` Records are matched by "${compare.key}".` : ""} Every other field is wording: fill it with something short and true.${dearIn(compare)}` : SHAPE.text,
    examples: shown.map((c, i) => example(p, c, i + 1)).join("\n"),
    shown: shown.length,
    exam: p.cases.filter(isForExam).length,
    now: source === undefined ? "None yet." : `${source}\n\n${mistakes!.count ? `It was wrong or not sure here:\n${mistakes!.text}` : "It gives every answer above."}`,
  };
}

const NAMES = { names: ["the model", "the code"], values: true } satisfies CompareWords;

const dearIn = ({ dear }: CompareSpec): string =>
  dear ? `\n${dear.map((v) => JSON.stringify(v)).join(" and ")} must not get lost. Code that gives another answer in its place, even once, is of no use here; asking the model instead costs little.` : "";

const codeInUse = (d: SchoolDeps, p: Pupil): Pick<Code, "source" | "given"> | undefined => {
  const use = p.learned?.use ?? 0;
  const source = codeOf(d.instanceRoot, p.manifest.name, p.step.name, use);
  const from = p.learned?.versions.find((v) => v.n === use)?.given;
  return source === undefined ? undefined : { source, ...(from !== undefined ? { given: from } : {}) };
};

/**
 * What a code would do here from now on with each of the kept answers: where the others have not proved the way that one
 * goes, it would leave it to the model (ways.ts).
 */
const wouldDo = async (d: SchoolDeps, p: Pupil, code: Pick<Code, "source" | "given">): Promise<Tried[]> =>
  onProvedWays(await tryOn(d.pure!, code, p.step, p.cases, p.config, NAMES), code.source, d.policy.codability.wayAt);

/** The same for a version that is here, for the owner who asks (`stem-cell rehearse`). */
export async function rehearseVersion(d: SchoolDeps, cell: string, step: string, n: number): Promise<Rehearsed[]> {
  const p = pupilOf(d, cell, step);
  const code = p.learned && codeInUse(d, { ...p, learned: { ...p.learned, use: n } });
  if (!code) throw new Error(`${cell}/${step} has no version ${n}: stem-cell learned ${cell}/${step} shows what there is`);
  if (!d.pure) throw new Error("code that a model wrote is run only in a jail, and bubblewrap is not usable here");
  return wouldDo(d, p, code);
}

/** The worker's own draft on the same cases: version 0, which every other version has to beat. */
async function draftOn(p: Pupil, cases: Case[]): Promise<Rehearsed[] | undefined> {
  if (p.step.executor !== "shadow") return undefined;
  const aside = mkdtempSync(join(tmpdir(), "exam-"));
  try {
    return await rehearse({ manifest: p.manifest, step: p.step, cases, code: makeCodeExecutor(p.paths.cellRoot), config: p.config, paths: { ...p.paths, cellOut: aside, cellRuns: aside } });
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }
}

const marksOf = (rows: Rehearsed[]): Marks => {
  const count = (said: Rehearsed["said"]): number => rows.filter((r) => r.said === said).length;
  const lost = rows.filter((r) => r.lost).length;
  return { agreed: count("agreed"), differed: count("differed"), unsure: count("not sure"), failed: count("failed"), ...(lost ? { lost } : {}) };
};

function mistakesOf(rows: Rehearsed[]): { count: number; text: string } {
  const wrong = rows.flatMap((r, i) => (r.said === "agreed" || r.said === "not compared" ? [] : [`example ${i + 1}: ${r.said}${r.note ? ` (${r.note})` : ""}`]));
  return { count: wrong.length, text: hideSecrets(wrong.slice(0, 40).join("\n")) };
}

/** The code in an answer: a file block, a fenced block, a fence inside a file block, or the whole of it. */
export function codeIn(answer: string): string | undefined {
  const file = /^=== file: [^\n]*===\n([\s\S]*?)\n=== end ===/m.exec(answer)?.[1];
  const block = /^\s*```[^\n]*\n([\s\S]*)\n```\s*$/.exec(file ?? "")?.[1] ?? file ?? /```(?:js|javascript|mjs)?\n([\s\S]*?)\n```/.exec(answer)?.[1] ?? answer;
  return /\bexport\s+default\b|\bexport\s*\{[^}]*\bdefault\b/.test(block) ? `${block.trim()}\n` : undefined;
}

const MAX_CODE = 60_000;

/** Why such code is not even tried. The jail stops the rest: this only tells the writer in words. */
export function wrongWithCode(source: string | undefined): string | undefined {
  if (source === undefined) return "the answer holds no module with a default export";
  if (source.length > MAX_CODE) return `it has ${source.length} characters, and ${MAX_CODE} is the most`;
  if (/^\s*import\b|\bimport\s*\(|\brequire\s*\(/m.test(source)) return "it imports something, and it runs alone";
  return undefined;
}

/** Is this word written like a name there, like an address or like a number? Ordinary words begin small, but for the first of a line. */
const likeAName = (letter: string, word: string): boolean =>
  (letter.match(/[\p{L}\p{M}\p{N}@._/-]+/gu) ?? []).filter((w) => plain(w).includes(word)).every((w) => /^\p{Lu}|[\d@]/u.test(w));

/**
 * Words in the code that stand in one single letter, and stand there like somebody's name, address or number: that is no
 * rule. The owner reads them before the code may answer, and before it goes to another machine. A name that its owner
 * writes in small letters is not found.
 */
export function wordsOfOne(source: string, cases: { text: string }[], known = ""): string[] {
  const letters = cases.map((c) => ({ text: c.text, small: plain(c.text) }));
  const asked = plain(known);
  return wordsIn(source, 4).filter((w) => {
    const word = plain(w);
    if (/^\d{1,4}$/.test(word) || asked.includes(word)) return false;
    const [one, another] = letters.filter((l) => l.small.includes(word));
    return one !== undefined && another === undefined && likeAName(one.text, word);
  });
}

const textIn = (v: unknown): string => (typeof v === "object" && v !== null ? Object.values(v).map(textIn).join("\n") : String(v ?? ""));
const textsOf = (p: Pupil): { text: string }[] => p.cases.map((c) => ({ text: textIn(given(p.step, { input: c.input, state: c.state, config: p.config })) }));

/** The words of a code that stand in one single letter of those that are kept now, for the owner who gives it away. */
export function wordsOfLetters(d: SchoolDeps, cell: string, step: string, source: string): string[] {
  const p = pupilOf(d, cell, step);
  return wordsOfOne(source, textsOf(p), p.step.prompt);
}

/**
 * A try has brought something when the new code settles so much more of the exam than the one that is there. Each version
 * begins anew to prove itself, and for one letter in a hundred that is a bad bargain.
 *
 * COUNTED 2026-12-23 by simulation, a thousand letters: without it the tries went on until the 526th, in four steps of a
 * hundred to the end, and the code answered 64% of the letters by itself. With five in a hundred the last try is at the
 * 446th, and it answers 62%.
 */
const WORTH_IT = 0.05;

/** How often it was right, of a hundred answers that it gave. */
const rightOf = (m: Marks): number => (m.agreed ? (100 * m.agreed) / (m.agreed + m.differed) : 0);
const reaches = (m: Marks, { goal }: Goal): boolean => !m.lost && rightOf(m) >= goal - 1e-9;

/** Code that is right as often as the owner asks for comes first, then the code that settles more: `by` so much of the exam. */
const betterThan = (a: Marks, b: Marks | undefined, goal: Goal, by = 0): boolean => {
  if (!b) return true;
  const right = Number(reaches(a, goal)) - Number(reaches(b, goal));
  const more = a.agreed - a.differed - (b.agreed - b.differed);
  return right > 0 || (right === 0 && more > 0 && more >= by * markedOf(a) - 1e-9);
};

/** How the step does without the new code, in the answers that count. Undefined: a model gives all of them. */
async function marksNow(d: SchoolDeps, p: Pupil, counts: (c: Case) => boolean): Promise<Marks | undefined> {
  const inUse = codeInUse(d, p);
  const rows = inUse ? (await wouldDo(d, p, inUse)).filter((_, i) => counts(p.cases[i]!)) : await draftOn(p, p.cases.filter(counts));
  return rows && marksOf(rows);
}

export interface Kept {
  kept: boolean;
  /** what happened, in words for a person */
  said: string;
  version?: number;
  exam?: Marks;
  before?: Marks;
  /** the code did not run at all, and this is why: its writer can put that right without another look at the letters */
  broken?: string;
}

/**
 * The exam. The best of the written codes is kept when it does better than what is there, and the try is noted either way.
 * `by`: the model that has written them. `again`: they are the second go of a try that is noted already.
 */
export async function examine(d: SchoolDeps, cell: string, step: string, answers: string[], { by, again }: { by?: string; again?: boolean } = {}): Promise<Kept> {
  const p = pupilOf(d, cell, step);
  const nothing = whyNothing(d, p);
  const at = new Date(d.now()).toISOString();
  const goOn = (said: string, missed = false, refused?: string): Kept => {
    // written down too, or the same would be asked again after every run
    if (!notLearnable(p.step)) noteTry(d.instanceRoot, cell, step, { at, said, question: p.question, missed: missed && !again, ...(refused !== undefined ? { refused } : {}) });
    return { kept: false, said };
  };
  if (nothing) return goOn(nothing.said, nothing.missed);
  const goal = goalOf(d.orgRoot, d.instanceRoot, cell);
  const before = await marksNow(d, p, isForExam);
  let best: { source: string; marks: Marks; broken?: string } | undefined;
  let why = "";
  for (const answer of answers) {
    const source = codeIn(answer);
    const wrong = wrongWithCode(source);
    if (wrong) {
      why = wrong;
      continue;
    }
    const rows = (await wouldDo(d, p, { source: source! })).filter((_, i) => isForExam(p.cases[i]!));
    const marks = marksOf(rows);
    const broken = marks.failed === rows.length ? (rows[0]?.note ?? "it breaks").slice(0, 500) : undefined;
    if (!best || betterThan(marks, best.marks, goal)) best = { source: source!, marks, ...(broken !== undefined ? { broken } : {}) };
  }
  // Nobody writes on the draft that came with the worker, so one that misses the goal will never reach it. It keeps its
  // place only until code comes that is right more often, however much of the work that code leaves to the model.
  const hopeless = before && !codeInUse(d, p) && !reaches(before, goal);
  const better = best && (hopeless ? rightOf(best.marks) > rightOf(before) : betterThan(best.marks, before, goal, WORTH_IT));
  if (!best?.marks.agreed || !better) {
    const did = best?.broken !== undefined ? `does not run (${best.broken})` : best && `gave ${inWords(best.marks)} at the exam`;
    const said = best ? `the new code ${did}, ${before ? `and the one there gives ${inWords(before)}, so it stays` : "so nothing was kept"}` : `nothing was kept: ${why}`;
    const broken = best ? best.broken : why;
    return { ...goOn(said, true, best?.source), ...(best ? { exam: best.marks } : {}), ...(before ? { before } : {}), ...(broken ? { broken } : {}) };
  }
  const single = wordsOfOne(best.source, textsOf(p), p.step.prompt);
  const l = keepVersion(d.instanceRoot, cell, step, { source: best.source, question: p.question, at, from: p.kept, exam: best.marks, ...(by ? { by } : {}), ...(single.length ? { single } : {}) });
  return { kept: true, said: l.tried!.said, version: l.use, exam: best.marks, ...(before ? { before } : {}) };
}

/**
 * The exam of code from another machine (skill.ts). Whoever wrote it has seen none of the answers here, so all of them
 * count, and no letter goes anywhere. What the giver says of it decides nothing. When it is good it begins beside the
 * model, as every new code does.
 *
 * MEASURED 2026-12-23 with a live bot that reads job offers. Code learned from 43 offers of one site gave 16 of 22 of its
 * other answers, and of the answers on two other sites 8 of 32 and 8 of 93, none of them wrong. (Before the writer was told to
 * begin with the question: 0 of 32 and 2 of 91.) On such a site 16 answers of its own were worth more: code learned from
 * them gave 6 and 8 of the next 16 by itself, and behind that code the one from the other site added nothing. So a skill is
 * for a machine that gets the same kind of letters, and these numbers say so in a second.
 */
export async function examineGiven(d: SchoolDeps, cell: string, step: string, theirs: { source: string; given: string; by?: string }): Promise<Kept> {
  const p = pupilOf(d, cell, step);
  const never = notLearnable(p.step);
  if (never) throw new Error(`${cell}/${step} cannot be answered by code: ${never}`);
  if (!d.pure) throw new Error("code of somebody else is run only in a jail, and bubblewrap is not usable here");
  const wrong = wrongWithCode(theirs.source);
  if (wrong) throw new Error(`this is no code for a step: ${wrong}`);
  const before = await marksNow(d, p, () => true);
  const rows = await tryOn(d.pure, theirs, p.step, p.cases, p.config, NAMES);
  const says = marksOf(rows);
  // Two numbers, because one of them alone misleads: what it would say here, and what of that it may say by itself today.
  const exam = marksOf(onProvedWays(rows, theirs.source, d.policy.codability.wayAt));
  const has = { exam, ...(before ? { before } : {}) };
  if (rows.length && !says.agreed) return { kept: false, said: `it is no good for this machine: ${inWords(says)}`, ...has };
  if (!betterThan(exam, before, goalOf(d.orgRoot, d.instanceRoot, cell))) return { kept: false, said: `it may give ${inWords(exam)} by itself here, and what is here gives ${inWords(before!)}, so that stays`, ...has };
  const l = keepVersion(d.instanceRoot, cell, step, { source: theirs.source, question: p.question, at: new Date(d.now()).toISOString(), from: 0, exam, given: theirs.given, ...(theirs.by !== undefined ? { by: theirs.by } : {}) });
  const said = rows.length
    ? `here it gives ${inWords(says)}. By itself it may give ${exam.agreed ? `${exam.agreed} of them` : "none of them"} today: the rest of it has not been proved here yet`
    : "no answers are kept here yet, so nothing is known about it";
  return { kept: true, said, version: l.use, ...has };
}

/** Lets the code answer, or takes it away. Whatever had made it lose its place is forgotten: somebody has looked. */
export function letAnswer(d: Pick<SchoolDeps, "orgRoot" | "instanceRoot" | "quarantine" | "now">, cell: string, step: string, to: { state: Learned["state"]; use?: number }): Learned {
  const p = pupilOf(d as SchoolDeps, cell, step);
  const never = notLearnable(p.step);
  if (never) throw new Error(`${cell}/${step} cannot be answered by code of this machine: ${never}`);
  if ((to.use ?? p.learned?.use ?? 0) === 0 && to.state !== "off" && p.step.executor !== "shadow") throw new Error(`${cell}/${step} has no code yet`);
  const lost = d.quarantine?.entry(cell, step)?.since;
  const l = switchTo(d.instanceRoot, cell, step, { ...to, at: new Date(d.now()).toISOString(), question: p.question, goal: goalOf(d.orgRoot, d.instanceRoot, cell), ...(lost !== undefined ? { lost } : {}) });
  d.quarantine?.clear(cell, step);
  return l;
}

export interface CodeStanding {
  state?: Learned["state"];
  stateSince?: string;
  version: number;
  /**
   * Codability: the share of the model's answers that the code in use gives as well, in its last runs, and of how many runs
   * that is a share. `was`: the same on the day of the last try.
   */
  now?: number;
  nowOf?: number;
  was?: number;
  wasOf?: number;
  /** that is as much as the goal asks for: nothing is left to write */
  covered?: true;
  /** when somebody last tried to write code for it */
  tried?: string;
  /** so often the model has answered since then, or ever, and for so much. What the code answers alone teaches nobody anything */
  runs: number;
  usd: number;
  /** what one answer of the model costs; absent where nobody knows, or where it costs nothing */
  usdEach?: number;
  /** answers kept now */
  examples: number;
  /** so many tries in a row have brought nothing. As many as its owner allows: nobody tries any more */
  misses?: number;
  givenUp?: true;
  /** what is good enough here, and what the code in use has shown of it so far */
  goal: Goal;
  checked: Shown;
  /** some of its answers must not get lost (`compare.dear`), so its code is checked more often */
  dear?: true;
  /** it was let on, and it is beside the model again */
  back?: Back;
}

/** The last answers of a code, wherever the model was asked as well. They count since then. */
export interface Shown extends ShadowEvidence {
  since?: string;
  /** so many of them are answers of its exam */
  exam?: number;
}

const round = (n: number): number => Math.round(n * 1e4) / 1e4;

/** How a code does is what it did in its last runs, and in no more of them than this: a good year does not hide a bad week. */
const LATE = 50;

/** How often the code was sure, times how often it was right where somebody looked. */
function codability(runs: StepEvent[], least: number): { share: number; of: number } | undefined {
  const late = runs.slice(-LATE);
  if (late.length < least) return undefined;
  const compared = late.filter((e) => e.shadowMatched !== undefined);
  const right = compared.length ? compared.filter((e) => e.shadowMatched).length / compared.length : 1;
  return { share: round((1 - late.filter((e) => e.unsure).length / late.length) * right), of: late.length };
}

/** A page asks this about every step of every worker, so it does not read a journal of years. */
const MANY = 1000;

/** What it takes to say where a step stands. */
export type StandingDeps = Pick<SchoolDeps, "orgRoot" | "instanceRoot" | "journal" | "policy" | "quarantine">;

/** The code has to be sure at least once in so many runs, or its sample is never full. Then it is worth little anyway. */
const RUNS_PER_ANSWER = 20;

/** A wrong number in a file stops its worker and is said there. A page about all the workers opens all the same. */
export function goalFor(orgRoot: string, instanceRoot: string, cell: string): Goal {
  try {
    return goalOf(orgRoot, instanceRoot, cell);
  } catch {
    return DEFAULT_GOAL;
  }
}

/** What the model is asked in a step today. A file that cannot be read is no other question: see `goalFor`. */
function askedToday(d: Roots, cell: string, cellRoot: string, step: StepDef, before: string): string {
  try {
    return questionOf(d, cell, step, configOf(d, cell, cellRoot));
  } catch {
    return before;
  }
}

/** So much of the sample there is by now. A MEASUREMENT and nothing else: what it earns is somebody else's call. */
export function shownSoFar(journal: JournalPort, cell: string, step: string, { sample }: Pick<Goal, "sample">, version?: number, since?: string): Shown {
  const events = journal.read({ cell, step, limit: sample * RUNS_PER_ANSWER, ...(since !== undefined ? { since } : {}) });
  return { ...shadowEvidence(events, sample, version), ...(since !== undefined ? { since } : {}) };
}

/** Where the runs are not enough yet, the exam fills up the sample. Its mistakes come first, so that room is found for each. */
function filledUp(ran: Shown, exam: Marks, sample: number): Shown {
  const n = Math.min(sample - ran.judged, exam.agreed + exam.differed);
  const lost = (ran.lost ?? 0) + (exam.lost ?? 0);
  return n > 0 ? { ...ran, judged: ran.judged + n, matched: ran.matched + Math.max(0, n - exam.differed), ...(lost ? { lost } : {}), exam: n } : ran;
}

/** Where a step stands on its way to code, from the journal. Undefined: it never will be code. */
export function standingOf(d: StandingDeps, cell: string, stepName: string): CodeStanding | undefined {
  const root = cellRootOf(d.orgRoot, d.instanceRoot, cell);
  const step = existsSync(join(root, "cell.toml")) ? loadManifest(join(root, "cell.toml")).steps.find((s) => s.name === stepName) : undefined;
  if (!step || notLearnable(step)) return undefined;
  const goal = goalFor(d.orgRoot, d.instanceRoot, cell);
  const all = d.journal.read({ cell, step: stepName, limit: Math.max(MANY, goal.every * RUNS_PER_ANSWER) }).filter(isFresh);
  const asked = all.filter(askedModel);
  const usdEach = priceOfAnswer(asked);
  const l = learnedOf(d.instanceRoot, cell, stepName);
  const tried = l?.tried?.at;
  const fresh = tried === undefined ? asked : asked.filter((e) => e.ts >= tried);
  // the whole life of the code in use, and not only what came after the last try: a try that brought nothing changes nothing
  const mine = all.filter((e) => (e.learned ?? 0) === (l?.use ?? 0) && (e.shadowMatched !== undefined || e.unsure || e.executor === "code"));
  const now = codability(mine, d.policy.codability.minRuns);
  const was = tried === undefined ? undefined : codability(mine.filter((e) => e.ts < tried), d.policy.codability.minRuns);
  const learned = l ? learnedSoFar(d, cell, step, l, goal, askedToday(d, cell, root, step, l.question)) : { checked: shownSoFar(d.journal, cell, stepName, goal) };
  return {
    version: l?.use ?? 0,
    ...(now ? { now: now.share, nowOf: now.of } : {}),
    ...(was ? { was: was.share, wasOf: was.of } : {}),
    ...(now && 100 * now.share >= goal.goal - 1e-9 && !learned.checked.lost ? { covered: true } : {}),
    ...(tried !== undefined ? { tried } : {}),
    runs: fresh.length,
    usd: round(fresh.reduce((sum, e) => sum + (e.costUsd ?? 0) + (e.countedUsd ?? 0), 0)),
    ...(usdEach !== undefined ? { usdEach: round(usdEach) } : {}),
    examples: countCases(join(d.instanceRoot, "out", "cells", cell), stepName),
    goal,
    ...(step.compare?.dear ? { dear: true } : {}),
    ...learned,
  };
}

/** What is known only where this machine has tried to write code, or its owner has said who answers. */
function learnedSoFar(d: StandingDeps, cell: string, step: StepDef, l: Learned, goal: Goal, today: string): Pick<CodeStanding, "state" | "stateSince" | "misses" | "givenUp" | "checked" | "back"> {
  const lost = d.quarantine?.entry(cell, step.name)?.since;
  const back = whyBack(l, goal, today, lost);
  const misses = missesOf(l, today);
  const since = countsSince(d.instanceRoot, cell, step.name, l, today, lost);
  const ran = since === undefined ? { judged: 0, matched: 0 } : shownSoFar(d.journal, cell, step.name, goal, l.use, since || undefined);
  const exam = examThatCounts(l, today, since);
  return {
    state: l.state,
    stateSince: l.since,
    ...(misses ? { misses } : {}),
    ...(misses >= goal.tries ? { givenUp: true } : {}),
    checked: exam ? filledUp(ran, exam, goal.sample) : ran,
    ...(back ? { back } : {}),
  };
}
