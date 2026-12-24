// Code that this machine has learned from the answers of its own model: where it lies, and how it stands in front of a step.
//
// WHY (2026-12-23). What a model has answered the same way fifty times is a rule, and a rule costs nothing. All the pieces
// were here: the draft beside the model, the kept answers, the rehearsal, the canary. Between them somebody had to sit
// down and write the code, so it was not written. Now a worker writes it (genome/step-smith) from the kept answers, and
// this file is about what happens to it afterwards.
//
// The worker whose step it is stays as it is: a release may replace its folder, and its manifest still says that a model
// answers. What was learned lies with the machine's own data, in `out/learned/<cell>/<step>/`, and has three states:
//
//   trying  the code runs beside the model for nothing, and the model's answer counts. Once it has reached the owner's goal
//           (`Goal` in config.ts: 95 of its last 50 answers in a hundred) it may answer
//   on      the code answers, on the ways through it that the answers here have proved (ways.ts). The model is asked where
//           the code is not sure or has no proof, and one run in twenty checks it
//   off     the owner has said no: the step runs as its worker declares it
//
// Version 0 is the draft that came with the worker (a shadow step's own module). It can be switched on the same way.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadJson, saveJson, type PureAnswer, type PurePort } from "@stem-cell/medium";
import { casesKept, casesOf, type Case } from "./cases.js";
import type { CompareWords } from "./compare.js";
import type { Goal } from "./config.js";
import { placesIn, valueAt } from "./executors.js";
import { asksModel, type CellManifest, type StepDef } from "./manifest.js";
import { verdictOn, type Rehearsed } from "./rehearsal.js";
import type { StepContext, StepResult } from "./steps.js";
import { low } from "./trust.js";
import { Proof, Ways, savedQuestion, savedWays, wayOf, type Way } from "./ways.js";

/** How the code did against the model's answers. A failure is counted apart, and it is no less against the code. */
export interface Marks {
  agreed: number;
  differed: number;
  unsure: number;
  failed: number;
  /** so many of the wrong ones were answers that must not get lost (compare.ts, `dear`) */
  lost?: number;
}

export const markedOf = (m: Marks): number => m.agreed + m.differed + m.unsure + m.failed;

/** "4 of 5, not sure 1" */
export const inWords = (m: Marks): string => {
  const wrong = m.differed + m.failed;
  const rest = [...(m.unsure ? [`not sure in ${m.unsure}`] : []), ...(wrong ? [`wrong in ${wrong}`] : []), ...(m.lost ? [`${m.lost} of these must not get lost`] : [])].join(", ");
  return `${m.agreed} of ${markedOf(m)} answers${rest ? ` (${rest})` : ""}`;
};

export interface Version {
  n: number;
  at: string;
  /** which model wrote it */
  by?: string;
  /** how many answers were kept when it was written */
  from: number;
  /** what it did with the answers that its writer had not seen, and what the model was asked then (`fingerprint`) */
  exam: Marks;
  question: string;
  /** words of it that stand in one single letter: a name perhaps, and hardly a rule */
  single?: string[];
  /** it was written on another machine (skill.ts): the fingerprint of the key that has signed it */
  given?: string;
}

export interface Learned {
  state: "trying" | "on" | "off";
  /** which version is in use; 0 is the worker's own draft */
  use: number;
  /** "" = since the first day */
  since: string;
  /** stands for what the model was asked when this code was written (`fingerprint`) */
  question: string;
  versions: Version[];
  /** what was good enough when it was let on: whoever raises the goal later wants to see that first */
  goal?: Pick<Goal, "goal" | "sample">;
  /** since when its answers count, where that is not `since`: being let on does not wipe out what it had shown */
  counts?: string;
  /** since it was let on it has been checked as often as its goal asks for, and it held (`checkOf`) */
  settled?: true;
  /**
   * The last time somebody tried to write better code, whether it was kept or not, and what came of it in words.
   * `misses`: so many tries in a row have brought nothing for this `question`.
   */
  tried?: { at: string; said: string; question: string; misses?: number };
}

/** Older ones than this many are thrown away. */
const VERSIONS_KEPT = 10;

const learnedDir = (instanceRoot: string): string => join(instanceRoot, "out", "learned");
const folderOf = (instanceRoot: string, cell: string, step: string): string => join(learnedDir(instanceRoot), cell, step);
const stateFile = (instanceRoot: string, cell: string, step: string): string => join(folderOf(instanceRoot, cell, step), "state.json");

export const codeFile = (instanceRoot: string, cell: string, step: string, n: number): string => join(folderOf(instanceRoot, cell, step), `${n}.mjs`);

/** The code of the last try when it was not kept, for whoever has paid for it and wants to see why. It never runs. */
export const refusedFile = (instanceRoot: string, cell: string, step: string): string => join(folderOf(instanceRoot, cell, step), "refused.mjs");

export function learnedOf(instanceRoot: string, cell: string, step: string): Learned | undefined {
  const file = stateFile(instanceRoot, cell, step);
  return existsSync(file) ? loadJson<Learned | undefined>(file, undefined) : undefined;
}

export function codeOf(instanceRoot: string, cell: string, step: string, n: number): string | undefined {
  const file = codeFile(instanceRoot, cell, step, n);
  return n > 0 && existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** Every step of this machine that has learned something. */
export function allLearned(instanceRoot: string): { cell: string; step: string; learned: Learned }[] {
  const folders = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : []);
  return folders(learnedDir(instanceRoot)).flatMap((cell) =>
    folders(join(learnedDir(instanceRoot), cell)).flatMap((step) => {
      const learned = learnedOf(instanceRoot, cell, step);
      return learned ? [{ cell, step, learned }] : [];
    }),
  );
}

const save = (instanceRoot: string, cell: string, step: string, l: Learned): Learned => {
  saveJson(stateFile(instanceRoot, cell, step), l);
  return l;
};

/** How a step stands before this machine has written anything. The draft that came with its worker counts from the first day. */
const untouched = (question: string): Learned => ({ state: "trying", use: 0, since: "", question, versions: [] });

/**
 * Written down whether the new code was kept or not: from here the answers are counted that have to come before the next
 * try. `missed`: something was written, and it was no good.
 */
export function noteTry(instanceRoot: string, cell: string, step: string, t: Omit<NonNullable<Learned["tried"]>, "misses"> & { missed?: boolean; refused?: string }): Learned {
  const { refused, missed, ...now } = t;
  const before = learnedOf(instanceRoot, cell, step) ?? untouched(t.question);
  const misses = missesOf(before, t.question) + (missed ? 1 : 0);
  const tried = { ...now, ...(misses ? { misses } : {}) };
  rmSync(refusedFile(instanceRoot, cell, step), { force: true });
  if (refused !== undefined) {
    mkdirSync(folderOf(instanceRoot, cell, step), { recursive: true });
    writeFileSync(refusedFile(instanceRoot, cell, step), refused);
  }
  return save(instanceRoot, cell, step, { ...before, tried });
}

/** So many tries in a row have brought nothing. Tries for another question say nothing about the one of today. */
export const missesOf = (l: Learned, today: string): number => (l.tried?.question === today ? (l.tried.misses ?? 0) : 0);

/** The same in words. */
export const inVain = (misses: number): string => (misses === 1 ? "one try has brought nothing" : `${misses} tries in a row have brought nothing`);

/** New code always begins beside the model, also where an older version has been answering. */
export function keepVersion(instanceRoot: string, cell: string, step: string, v: Omit<Version, "n"> & { source: string }): Learned {
  const { source, ...about } = v;
  const before = learnedOf(instanceRoot, cell, step);
  const n = Math.max(0, ...(before?.versions ?? []).map((x) => x.n)) + 1;
  const said = `version ${n} gave ${inWords(v.exam)} at its exam, and it runs beside the model`;
  mkdirSync(folderOf(instanceRoot, cell, step), { recursive: true });
  writeFileSync(codeFile(instanceRoot, cell, step, n), source);
  rmSync(refusedFile(instanceRoot, cell, step), { force: true });
  const versions = [...(before?.versions ?? []), { n, ...about }];
  for (const old of versions.slice(0, -VERSIONS_KEPT)) rmSync(codeFile(instanceRoot, cell, step, old.n), { force: true });
  return save(instanceRoot, cell, step, { state: "trying", use: n, since: v.at, question: v.question, versions: versions.slice(-VERSIONS_KEPT), tried: { at: v.at, said, question: v.question } });
}

/**
 * Says who answers from now on. `question` is what the model is asked today and `goal` what is good enough today, because
 * that is what the code was found good for.
 */
export function switchTo(instanceRoot: string, cell: string, step: string, to: { state: Learned["state"]; use?: number; at: string; question: string; goal?: Goal; lost?: string }): Learned {
  const l = learnedOf(instanceRoot, cell, step) ?? untouched(to.question);
  const use = to.use ?? l.use;
  if (use > 0 && !existsSync(codeFile(instanceRoot, cell, step, use))) throw new Error(`${cell}/${step} has no version ${use}`);
  const on = to.state === "on" && {
    ...(to.goal ? { goal: { goal: to.goal.goal, sample: to.goal.sample } } : {}),
    ...(use === l.use ? { counts: countsSince(instanceRoot, cell, step, l, to.question, to.lost) ?? to.at } : {}),
  };
  return save(instanceRoot, cell, step, { state: to.state, use, since: to.at, question: to.question, versions: l.versions, ...on, ...(l.tried ? { tried: l.tried } : {}) });
}

/**
 * Code that was just let on is checked every third time, until there are as many checks as its goal asks for.
 *
 * COUNTED 2026-12-23 for 95 of 50, by simulation. Whoever waits long enough sees fifty good answers in a row of code that
 * is right 90 times in a hundred. With one check in twenty from the first day it then stayed for 600 answers, and of all
 * the answers that went out 6.8% were wrong, where the owner had asked for 5 at most. Every third to begin with: 4.0% at
 * most, however good the code is. And good code costs the same fifty questions, once.
 */
const AT_FIRST = 1 / 3;

/**
 * Where something must not get lost (`dear`), it stays at that: with one check in twenty, twenty orders are gone on the
 * average before anybody sees the first one.
 */
const checkOf = (l: Pick<Learned, "settled">, check: number, dear = false): number => ((l.settled && !dear) || !check ? check : Math.max(check, AT_FIRST));

/** One answer in so many is checked: of code that was just let on, and of code that has settled. 0 = none. */
export function checksIn(check: number, dear = false): { first: number; later: number } {
  const oneIn = (share: number): number => (share ? Math.round(1 / share) : 0);
  return { first: oneIn(checkOf({}, check, dear)), later: oneIn(checkOf({ settled: true }, check, dear)) };
}

/** Its checks have borne it out. Somebody may have switched it in the meantime, and then this was about something else. */
export function settle(instanceRoot: string, cell: string, step: string, as: Pick<Learned, "use" | "since">): void {
  const l = learnedOf(instanceRoot, cell, step);
  if (l?.state === "on" && l.use === as.use && l.since === as.since) save(instanceRoot, cell, step, { ...l, settled: true });
}

/** Is more asked of the code today than on the day it was let on? */
const isMore = (now: Goal, then: Learned["goal"]): boolean => then !== undefined && (now.goal > then.goal || now.sample > then.sample);

/** Why code can never take a step over, in words; undefined = it may. */
export function notLearnable(s: StepDef): string | undefined {
  if (!asksModel(s)) return "it asks no model";
  if (s.executor === "code") return "it is code already, and that code belongs to its worker";
  if (s.executor === "replay") return "it plays a recording back";
  if (s.tools?.length || s.mcp_tools?.length) return "its model looks something up, and a function sees only the question";
  if (s.files_to !== undefined) return "its answer is files";
  if (s.shape_only) return "its prompt may not show what it is about (shape_only)";
  if (casesKept(s) === 0) return "none of its answers are kept (cases = 0)";
  return undefined;
}

const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v) ?? "").digest("hex").slice(0, 16);

/**
 * Stands for everything the model is told besides the message: the prompt, which fields are the decision, the owner's
 * corrections and the settings that the prompt names. When one of them changes, the code answers yesterday's question,
 * and it goes back beside the model until it has proved itself again.
 */
export function fingerprint(step: StepDef, config: Record<string, unknown>, corrections: string[]): string {
  const settings = placesIn(step.prompt ?? "").filter((p) => p.startsWith("config."));
  return sha([step.prompt, decisionOf(step), corrections, settings.map((p) => valueAt(p, { config }) ?? null)]);
}

/** Which fields are the decision. What a wrong one costs (`dear`) is no other question. */
function decisionOf({ compare }: StepDef): unknown {
  if (!compare) return null;
  const { dear: _, ...decision } = compare;
  return decision;
}

/** Stands for what the model is asked in this step on any machine: without its settings and its owner's corrections. */
export const purposeOf = (step: StepDef): string => sha([step.prompt, decisionOf(step)]);

/** What a function is given: the values that the question to the model is made of, under the same names, and nothing else. */
export function given(step: StepDef, ctx: Pick<StepContext, "input" | "state" | "config">): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // the shorter name first: `state.brief` is a whole table, and `state.brief.text` stands in it already
  for (const path of placesIn(step.prompt ?? "").sort((a, b) => a.length - b.length)) {
    const value = valueAt(path, { input: ctx.input, state: ctx.state, config: ctx.config });
    if (value === undefined) continue;
    const names = path.split(".");
    let at = out;
    for (const name of names.slice(0, -1)) at = (at[name] ??= {}) as Record<string, unknown>;
    at[names.at(-1)!] ??= structuredClone(value);
  }
  return out;
}

/** The answer of a function in the shape of a model's answer, so that whatever comes after the step reads either. */
export function asAnswer(step: StepDef, a: PureAnswer): StepResult {
  if ("failed" in a) throw new Error(`the learned code failed: ${a.failed}`);
  const { said } = a;
  if (said !== null && typeof said === "object") {
    const o = said as Record<string, unknown>;
    // The model is asked about the whole list, so one record that the code is not sure of sends the whole list there.
    const unsure = (Array.isArray(said) ? said : [said]).find((r): r is { askModel: string } => typeof (r as { askModel?: unknown } | null)?.askModel === "string");
    if (unsure) return { askModel: unsure.askModel.slice(0, 200) || "without a reason" };
    if (typeof o.text === "string" && Object.keys(o).length === 1) return { output: { text: o.text } };
    if (Array.isArray(said) && step.compare?.format === "jsonl") return { output: { text: said.map((r) => JSON.stringify(r)).join("\n") } };
    return { output: { text: JSON.stringify(said) } };
  }
  if (said === null) throw new Error("the learned code gave no answer");
  return { output: { text: String(said) } };
}

/** The code of a version, and what has to be known to judge it. */
export interface Code {
  version: number;
  source: string;
  /** what the model is asked today (`fingerprint`) */
  question: string;
  given?: string;
}

/** What a code did with one kept answer, and which way it went there. */
export interface Tried extends Rehearsed {
  way?: Way;
}

const wayFor = (code: Pick<Code, "source" | "given">, ran: number[], question: unknown): Way => wayOf(ran, code.given === undefined ? undefined : { source: code.source, question });

/** One code on many kept answers, in one process. */
export async function tryOn(pure: PurePort, code: Pick<Code, "source" | "given">, step: StepDef, cases: Case[], config: Record<string, unknown>, words?: CompareWords): Promise<Tried[]> {
  const questions = cases.map((c) => given(step, { input: c.input, state: c.state, config }));
  const said = await pure.answer({ source: code.source, questions });
  return cases.map((c, i) => {
    const about = { at: c.at, runId: c.runId };
    const a = said[i]!;
    try {
      return { ...about, ...verdictOn(step, c, asAnswer(step, a), words), ...("said" in a ? { way: wayFor(code, a.ran, questions[i]) } : {}) };
    } catch (e) {
      return { ...about, said: "failed", note: (e as Error).message };
    }
  });
}

const isCounted = (t: Tried): t is Tried & { way: Way } => t.way !== undefined && (t.said === "agreed" || t.said === "differed");

/** The same as it will be from now on: where all the other answers have not proved the way, the code does not answer. */
export function onProvedWays(rows: Tried[], source: string, wayAt: number): Tried[] {
  const ways = new Ways(source);
  for (const r of rows.filter(isCounted)) ways.add(r.way, r.said === "agreed");
  return rows.map((r) => {
    if (!isCounted(r)) return r;
    ways.add(r.way, r.said === "agreed", -1);
    const why = ways.open(r.way, wayAt);
    ways.add(r.way, r.said === "agreed");
    if (why === undefined) return r;
    const { lost: _, ...asked } = r; // the model gets it, so nothing is lost
    return { ...asked, said: "not sure", note: why };
  });
}

/** What the code of a step has proved here so far, part by part. */
const waysFile = (cellOut: string, step: string): string => join(cellOut, "ways", `${step}.json`);

/** The lines of this version that still send a question to the model. Undefined: it has not run here yet. */
export const openLinesOf = (cellOut: string, step: string, version: number, source: string, wayAt: number): number[] | undefined => savedWays(waysFile(cellOut, step), version, source)?.openLines(wayAt);

const askedLast = (instanceRoot: string, cell: string, step: string, l: Learned): ReturnType<typeof savedQuestion> =>
  l.use ? savedQuestion(waysFile(join(instanceRoot, "out", "cells", cell), step), l.use) : undefined;

/**
 * Since when the answers of the code in use count for the goal or against it: since it was written, since its question is
 * the one of `today`, and since it lost its place (`lost`), or yesterday's right answers would bring it back at once.
 * Undefined: it has not answered the question of today yet.
 */
export function countsSince(instanceRoot: string, cell: string, step: string, l: Learned, today: string, lost = ""): string | undefined {
  const asked = askedLast(instanceRoot, cell, step, l);
  return asked && asked.question !== today ? undefined : [l.counts ?? l.since, asked?.since ?? "", lost].sort().at(-1)!;
}

/**
 * The exam of the code in use, for as long as it speaks for it: the model is asked the same as then, and nobody has begun to
 * count anew since. Its writer had not seen these answers, so they are worth as much as any later one.
 *
 * COUNTED 2026-12-23 by simulation, with a try after every 20 answers and the goal at 95 of 50: code begins to answer at the
 * 155th letter with them and at the 226th without. Of all the letters after that, 3.4% at most get a wrong answer,
 * however good the code is, and 3.0% without them.
 */
export function examThatCounts(l: Learned, today: string, since: string | undefined): Marks | undefined {
  const v = l.versions.find((x) => x.n === l.use);
  return v && v.question === today && v.at === since ? v.exam : undefined;
}

/** Why code that was let on is beside the model again: it had begun to differ, the model is asked something else now, or its owner asks for more. */
export type Back = "differs" | "question" | "goal";

export function whyBack(l: Learned, goal: Goal, today: string, lost?: string): Back | undefined {
  if (l.state !== "on") return undefined;
  if (lost !== undefined) return "differs";
  if (l.question !== today) return "question";
  return isMore(goal, l.goal) ? "goal" : undefined;
}

/** The code answers one message. What it cannot do, or has not proved yet, is a case for the model, never a failed run. */
export async function answerByCode(pure: PurePort, code: Code, step: StepDef, ctx: StepContext, o: { wayAt: number; at: string }): Promise<StepResult> {
  const question = given(step, ctx);
  let said: PureAnswer | undefined;
  try {
    [said] = await pure.answer({ source: code.source, questions: [question] });
  } catch (e) {
    return { askModel: (e instanceof Error ? e.message : String(e)).slice(0, 200) }; // about this machine, and no word of the letter
  }
  let r: StepResult;
  try {
    r = asAnswer(step, said!);
  } catch {
    return { askModel: "its code broke on this one" };
  }
  // The reason goes into the journal, and the journal keeps nobody's words. One that stands in the code as it is holds none;
  // one that the code puts together ("listing 4711", "from Anna") may.
  if (r.askModel !== undefined) return code.source.includes(r.askModel) ? r : { askModel: "its code is not sure" };
  const proof = new Proof({
    file: waysFile(ctx.paths.cellOut, step.name),
    version: code.version,
    question: code.question,
    at: o.at,
    source: code.source,
    kept: async () => (await tryOn(pure, code, step, casesOf(ctx.paths.cellOut, step.name), ctx.config)).filter(isCounted).map(({ way, said: did }) => ({ way, right: did === "agreed" })),
  });
  const way = wayFor(code, (said as { ran: number[] }).ran, question);
  const why = (await proof.ways()).open(way, o.wayAt);
  return {
    output: r.output,
    judged: (right) => proof.add(way, right),
    ...(code.given === undefined ? {} : { trust: low(`code-from:${code.given}`) }),
    ...(why === undefined ? {} : { askModel: why }),
  };
}

export interface InUse {
  version: number;
  /** absent for version 0, which is the step's own module */
  code?: Code;
}

export interface Standing {
  instanceRoot: string;
  config: Record<string, unknown>;
  corrections: string[];
  /** is there a jail to run such code in? */
  canRun: boolean;
  /** what share of its runs a step that answers by itself is still checked with the model, once it has settled */
  check: number;
  goal: Goal;
  /** has drift been confirmed on this step, so that it has to prove itself again? */
  drifted: (step: string) => boolean;
}

/** The manifest as it runs on this machine: each step with learned code has it beside or in front of its model. */
export function withLearned(manifest: CellManifest, o: Standing): { manifest: CellManifest; inUse: Map<string, InUse> } {
  const inUse = new Map<string, InUse>();
  const steps = manifest.steps.map((step): StepDef => {
    const l = notLearnable(step) ? undefined : learnedOf(o.instanceRoot, manifest.name, step.name);
    if (!l || l.state === "off") return step;
    const source = codeOf(o.instanceRoot, manifest.name, step.name, l.use);
    if (l.use === 0 ? step.executor !== "shadow" : source === undefined || !o.canRun) return step;
    const question = fingerprint(step, o.config, o.corrections);
    const from = l.versions.find((v) => v.n === l.use)?.given;
    inUse.set(step.name, { version: l.use, ...(source !== undefined ? { code: { version: l.use, source, question, ...(from !== undefined ? { given: from } : {}) } } : {}) });
    const answers = l.state === "on" && !o.drifted(step.name) && l.question === question && !isMore(o.goal, l.goal);
    return answers ? { ...step, executor: "code", canary: step.canary ?? checkOf(l, o.check, step.compare?.dear !== undefined) } : { ...step, executor: "shadow" };
  });
  return { manifest: inUse.size ? { ...manifest, steps } : manifest, inUse };
}
