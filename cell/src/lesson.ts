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
import { recordsOf, type CompareWords } from "./compare.js";
import { loadLayeredConfig, type Policy } from "./config.js";
import { readCorrections, whatIsCorrected, withCorrections } from "./corrections.js";
import { makeCodeExecutor } from "./executors.js";
import { cellRootOf } from "./genomes.js";
import { codeOf, fingerprint, given, inWords, keepVersion, learnedOf, noteTry, notLearnable, onProvedWays, shareOf, switchTo, tryOn, type Code, type Learned, type Marks, type Tried } from "./learned.js";
import { loadManifest, type CellManifest, type StepDef } from "./manifest.js";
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

function pupilOf(d: SchoolDeps, cell: string, stepName: string): Pupil {
  const cellRoot = cellRootOf(d.orgRoot, d.instanceRoot, cell);
  if (!cell || !existsSync(join(cellRoot, "cell.toml"))) throw new Error(`there is no worker "${cell}"`);
  const manifest = loadManifest(join(cellRoot, "cell.toml"));
  const step = manifest.steps.find((s) => s.name === stepName);
  if (!step) throw new Error(`${cell} has no step "${stepName}"`);
  const config = loadLayeredConfig<Record<string, unknown>>(d.orgRoot, cellRoot, {}, { cellName: cell, instanceRoot: d.instanceRoot });
  const paths = { cellRoot, instanceRoot: d.instanceRoot, cellOut: join(d.instanceRoot, "out", "cells", cell), cellRuns: join(d.instanceRoot, "runs", cell) };
  const learned = learnedOf(d.instanceRoot, cell, stepName);
  const cases = casesOf(paths.cellOut, stepName);
  return {
    manifest,
    step,
    config,
    paths,
    question: fingerprint(step, config, whatIsCorrected(d.instanceRoot, cell)),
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

/** The newest ones, but from every kind of decision in turn: an answer that was given twice in fifty has to be among them. */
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

function whyNothing(d: SchoolDeps, p: Pupil): string | undefined {
  const at = `${p.manifest.name}/${p.step.name}`;
  const never = notLearnable(p.step);
  if (never) return `${at} cannot become code: ${never}`;
  if (!d.pure) return "code that a model wrote is run only in a jail, and this process has none";
  const { mine } = d;
  const theirs = d.modelOf(p.manifest.name);
  const seen = (c: Case): boolean => mine?.own === true || (mine?.provider !== undefined && (c.provider ?? theirs?.provider) === mine.provider);
  const unseen = p.cases.filter((c) => !seen(c)).length;
  p.cases = p.cases.filter(seen);
  const hidden = p.cases.filter(isForExam).length;
  if (hidden < 1 || p.cases.length - hidden < 2) {
    const elsewhere = unseen ? `; ${unseen} more went to a model of somebody else, and they are not shown to ${mine?.provider ?? "this one"}` : "";
    return `${at} has ${p.cases.length} kept answer(s), and that is too few to write from and to examine with${elsewhere}`;
  }
  const kinds = new Set(p.cases.map((c) => decisionIn(p.step, c.output))).size;
  if (!p.step.compare && kinds > p.cases.length / 2) return `${at} gives a new text almost every time (${kinds} different ones in ${p.cases.length}). If one field of it is the decision, name it under [steps.compare]`;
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
  if (nothing) return { nothing, question: "", decision: "", examples: "", shown: 0, exam: 0, now: "" };
  const shown = chosen(p, p.cases.filter((c) => !isForExam(c)));
  const { compare } = p.step;
  const inUse = codeInUse(d, p);
  // what somebody else has written is read by the owner, and not by the model that writes for this machine
  const source = inUse?.given === undefined ? inUse?.source : undefined;
  const mistakes = source === undefined ? undefined : mistakesOf(await tryOn(d.pure!, { source }, p.step, shown, p.config, NAMES));
  return {
    question: hideSecrets(withCorrections(p.step.prompt!, readCorrections(d.instanceRoot, cell).lines)),
    decision: compare ? `${SHAPE[compare.format]} These fields are the decision and have to be right: ${compare.equal.join(", ")}.${compare.key ? ` Records are matched by "${compare.key}".` : ""} Every other field is wording: fill it with something short and true.` : SHAPE.text,
    examples: shown.map((c, i) => example(p, c, i + 1)).join("\n"),
    shown: shown.length,
    exam: p.cases.filter(isForExam).length,
    now: source === undefined ? "None yet." : `${source}\n\n${mistakes!.count ? `It was wrong or not sure here:\n${mistakes!.text}` : "It gives every answer above."}`,
  };
}

const NAMES = { names: ["the model", "the code"], values: true } satisfies CompareWords;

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
  return { agreed: count("agreed"), differed: count("differed"), unsure: count("not sure"), failed: count("failed") };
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

/** Code that is right as often as the owner asks for comes first, then the code that settles more. */
const betterThan = (a: Marks, b: Marks | undefined, agreeAt: number): boolean => {
  if (!b) return true;
  const right = (m: Marks): number => (m.agreed && m.agreed / (m.agreed + m.differed) >= agreeAt - 1e-9 ? 1 : 0);
  return right(a) - right(b) > 0 || (right(a) === right(b) && a.agreed - a.differed > b.agreed - b.differed);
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
}

/** The exam. The best of the written codes is kept when it does better than what is there, and the try is noted either way. */
export async function examine(d: SchoolDeps, cell: string, step: string, answers: string[], by?: string): Promise<Kept> {
  const p = pupilOf(d, cell, step);
  const nothing = whyNothing(d, p);
  const at = new Date(d.now()).toISOString();
  const goOn = (said: string, share: number, refused?: string): Kept => {
    // written down too, or the same would be asked again after every run
    if (!notLearnable(p.step)) noteTry(d.instanceRoot, cell, step, { at, from: p.kept, share, said, question: p.question, ...(refused !== undefined ? { refused } : {}) });
    return { kept: false, said };
  };
  if (nothing) return goOn(nothing, p.learned?.tried?.share ?? 0);
  const { agreeAt } = d.policy.codability;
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
    const broken = marks.failed === rows.length ? (rows[0]?.note ?? "it breaks") : undefined;
    if (!best || betterThan(marks, best.marks, agreeAt)) best = { source: source!, marks, ...(broken !== undefined ? { broken } : {}) };
  }
  if (!best?.marks.agreed || !betterThan(best.marks, before, agreeAt)) {
    const did = best?.broken !== undefined ? `does not run (${best.broken.slice(0, 200)})` : best && `gave ${inWords(best.marks)} at the exam`;
    const said = best ? `the new code ${did}, ${before ? `and the one there gives ${inWords(before)}, so it stays` : "so nothing was kept"}` : `nothing was kept: ${why}`;
    return { ...goOn(said, (before && shareOf(before)) ?? 0, best?.source), ...(best ? { exam: best.marks } : {}), ...(before ? { before } : {}) };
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
 * MEASURED 2026-12-23 with a live bot that reads job offers. Code learned from the offers of one site gave 13 of 22 of its
 * later answers, and of the answers on two other sites 0 of 32 and 2 of 91. It was wrong in none of them: it knew the words
 * of its own site. So a skill is for a machine that gets the same kind of letters, and these numbers say so in a second.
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
  if (!betterThan(exam, before, d.policy.codability.agreeAt)) return { kept: false, said: `it may give ${inWords(exam)} by itself here, and what is here gives ${inWords(before!)}, so that stays`, ...has };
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
  const l = switchTo(d.instanceRoot, cell, step, { ...to, at: new Date(d.now()).toISOString(), question: p.question });
  d.quarantine?.clear(cell, step);
  return l;
}

export interface CodeStanding {
  state?: Learned["state"];
  stateSince?: string;
  version: number;
  /**
   * Codability: the share of the model's answers that the code gives as well. `now` in the last window of runs, `was`
   * before that: in the runs since the last try when there are enough of them, and at its exam when there are not.
   */
  was?: number;
  now?: number;
  /** when somebody last tried to write code for it */
  tried?: string;
  /** what has passed since then, or ever; no more than the last MANY runs are counted */
  runs: number;
  usd: number;
  /** answers kept now, and at the last try */
  examples: number;
  from?: number;
  /** the question has changed since, or the code has begun to differ: it is beside the model again */
  back?: boolean;
}

const round = (n: number): number => Math.round(n * 1e4) / 1e4;

/** How often the code was sure, times how often it was right where somebody looked. */
function codability(runs: StepEvent[]): number {
  const compared = runs.filter((e) => e.shadowMatched !== undefined);
  const right = compared.length ? compared.filter((e) => e.shadowMatched).length / compared.length : 1;
  return (1 - runs.filter((e) => e.unsure).length / runs.length) * right;
}

/** A page asks this about every step of every worker, so it does not read a journal of years. */
const MANY = 1000;

/** What it takes to say where a step stands. */
export type StandingDeps = Pick<SchoolDeps, "orgRoot" | "instanceRoot" | "journal" | "policy" | "quarantine">;

/** Where a step stands on its way to code, from the journal. Undefined: it never will be code. */
export function standingOf(d: StandingDeps, cell: string, stepName: string): CodeStanding | undefined {
  const root = cellRootOf(d.orgRoot, d.instanceRoot, cell);
  const step = existsSync(join(root, "cell.toml")) ? loadManifest(join(root, "cell.toml")).steps.find((s) => s.name === stepName) : undefined;
  if (!step || notLearnable(step)) return undefined;
  const l = learnedOf(d.instanceRoot, cell, stepName);
  const since = l?.tried?.at;
  const { window, minRuns } = d.policy.codability;
  const events = d.journal.read({ cell, step: stepName, limit: MANY, ...(since !== undefined ? { since } : {}) }).filter((e) => !e.replayed && (e.status ?? "ok") === "ok");
  const mine = events.filter((e) => (e.learned ?? 0) === (l?.use ?? 0) && (e.shadowMatched !== undefined || e.unsure || e.executor === "code"));
  const earlier = mine.slice(0, -window);
  const was = earlier.length >= window ? codability(earlier) : l?.tried?.share;
  return {
    ...(l ? { state: l.state, stateSince: l.since } : {}),
    version: l?.use ?? 0,
    ...(was !== undefined ? { was: round(was) } : {}),
    ...(l?.tried ? { from: l.tried.from, tried: l.tried.at } : {}),
    ...(mine.length >= minRuns ? { now: round(codability(mine.slice(-window))) } : {}),
    runs: events.length,
    usd: round(events.reduce((sum, e) => sum + (e.costUsd ?? 0) + (e.countedUsd ?? 0), 0)),
    examples: countCases(join(d.instanceRoot, "out", "cells", cell), stepName),
    ...(l?.state === "on" && d.quarantine?.has(cell, stepName) ? { back: true } : {}),
  };
}
