// Answers that a model gave before this program was there, or somewhere else, kept as if they had been given here.
//
// WHY (2026-12-24). Whoever comes here has asked a model the same question for months already, and has the answers in a log.
// Without them the first code has to wait until enough new ones have come. COUNTED that day on a live bot that had kept six
// answers: its journal still held 160. Sixty of them were the exam, and at the exam the code gave 34 of the 50 answers that
// the goal asks for, on its first day.
//
// A line of the file is one answer: { "input": {…}, "state": {…}, "answer": …, "at": "…", "provider": "…" }. `input` and
// `state` hold what the question is made of, under the names that the prompt gives them. `provider` says whose model that
// was, because the letters are shown only to a model of the same maker (lesson.ts).
import { createHash } from "node:crypto";
import { join } from "node:path";
import { saveJson } from "@stem-cell/medium";
import { caseName, casesFolder, casesKept, type Case } from "./cases.js";
import { recordsOf } from "./compare.js";
import { fill, valueAt } from "./executors.js";
import { given, notLearnable } from "./learned.js";
import { pupilOf, type SchoolDeps } from "./lesson.js";
import type { StepDef } from "./manifest.js";
import type { StepContext } from "./steps.js";

export interface Brought {
  /** they are examples now */
  kept: number;
  /** they were here already */
  known: number;
  /** older ones, for which there was no room */
  over: number;
  /** what cannot be used, by the number of its line */
  useless: { line: number; why: string }[];
}

type Line = { at?: unknown; runId?: unknown; input?: unknown; state?: unknown; answer?: unknown; provider?: unknown };
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function lineIn(text: string): Line | undefined {
  try {
    const v: unknown = JSON.parse(text.trim()); // a file from Windows begins with a mark of its own
    return isTable(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Why nothing can be learned from this answer, in words; undefined = it can. */
function whyUseless(step: StepDef, config: Record<string, unknown>, l: Line): string | undefined {
  const ctx = { input: isTable(l.input) ? l.input : {}, state: isTable(l.state) ? l.state : {}, config } as unknown as StepContext;
  const missing = fill(step.prompt!, ctx).missing.filter((name) => /^(input|state)\./.test(name));
  if (missing.length) return `it has no ${missing.join(" and no ")}, and the model is asked about that`;
  if (l.answer === undefined || l.answer === null || l.answer === "") return "it has no answer";
  const { compare } = step;
  if (!compare) return undefined;
  const records = recordsOf(l.answer, compare.format);
  const silent = compare.equal.filter((f) => !records.length || records.some((r) => valueAt(f, r) === undefined));
  return silent.length ? `its answer says nothing about ${silent.join(" and ")}` : undefined;
}

/** The answers in `lines`, one JSON object to a line, become examples of this step and part of its exam. */
export function bringAnswers(d: Pick<SchoolDeps, "orgRoot" | "instanceRoot" | "now">, cell: string, stepName: string, lines: string): Brought {
  const { step, config, cases, paths } = pupilOf(d, cell, stepName);
  const never = notLearnable(step);
  if (never) throw new Error(`${cell}/${stepName} cannot become code: ${never}`);
  const now = d.now();
  const here = new Set(cases.map((c) => c.runId));
  const seen = new Map<string, number>();
  const useless: Brought["useless"] = [];
  let known = 0;
  const found = lines.split("\n").flatMap((text, i): Case[] => {
    if (!text.trim()) return [];
    const l = lineIn(text);
    const why = l ? whyUseless(step, config, l) : "it is no JSON object";
    if (!l || why !== undefined) {
      useless.push({ line: i + 1, why: why! });
      return [];
    }
    const input = isTable(l.input) ? l.input : {};
    const state = isTable(l.state) ? l.state : {};
    const answer = typeof l.answer === "string" ? l.answer : JSON.stringify(l.answer);
    // the same question may have come many times, and it counts as often; the same file may come twice, and it does not
    const same = createHash("sha256").update(JSON.stringify([given(step, { input, state, config }), answer, l.at ?? null])).digest("hex").slice(0, 16);
    const times = (seen.get(same) ?? 0) + 1;
    seen.set(same, times);
    const runId = typeof l.runId === "string" && l.runId ? l.runId : `brought:${same}:${times}`;
    if (here.has(runId)) {
      known++;
      return [];
    }
    here.add(runId);
    const at = typeof l.at === "string" || typeof l.at === "number" ? new Date(l.at).getTime() : now;
    return [{ at: new Date(Number.isNaN(at) ? now : at).toISOString(), runId, type: "brought", input, state, output: { text: answer }, ...(typeof l.provider === "string" ? { provider: l.provider } : {}) }];
  });
  found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const room = Math.max(0, casesKept(step) - cases.length);
  const kept = room ? found.slice(-room) : [];
  // the name says since when it is here, because after a month here it goes (cases.ts)
  kept.forEach((c, i) => saveJson(join(casesFolder(paths.cellOut, stepName), caseName(now - kept.length + i, c.runId)), c));
  return { kept: kept.length, known, over: found.length - kept.length, useless };
}
