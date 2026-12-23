// A worker's own questions, put to every model the machine is connected to: who gives the same answers, what one answer
// costs, and how long it takes.
//
// WHY (2026-12-23, asked for by the owner). Which model is good enough for a step was a guess in its settings, and the
// price list says nothing about it: a small model may be right every time on this kind of letter. The questions are kept
// anyway (cases.ts), so the guess can be replaced by a count.
//
// Every question goes the way a run goes: the same prompt with the owner's corrections, the same filter of a shape_only
// step, the same budget. What an answer would have caused does not happen: no file, no message, no next step.
//
// Paid models answer question by question, side by side. So when the money ends, all of them have answered the same
// ones, and the count is fair. Models on the owner's own hardware take turns: two at once only slow each other down.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelFailure, loadJson, saveJson, type BudgetPort, type ClockPort, type JournalPort, type ModelPort } from "@stem-cell/medium";
import type { Case } from "./cases.js";
import type { Corrections } from "./corrections.js";
import { RunStopped } from "./diagnostics.js";
import { ModelStepFailed, makeAiExecutor } from "./executors.js";
import { asksModel, type CellManifest, type StepDef } from "./manifest.js";
import { MEASURE_STEP } from "./projections.js";
import { rehearse } from "./rehearsal.js";
import { hideSecrets } from "./secrets.js";
import { addSpend, spendFields, usd, type Spend, type TotalSpend } from "./spend.js";
import { judge, type StepContext, type StepFn, type StepResult } from "./steps.js";

export interface Contender {
  /** the name in the machine's list */
  name: string;
  port: ModelPort;
}

export interface MeasuredAnswer extends Spend {
  /** absent when there was no answer; the reason is in `note` */
  text?: string;
  /** the model itself, as its maker calls it */
  model?: string;
  /** "not compared": the step does not say what its decision is, or the answers hold nothing of it */
  said: "agreed" | "differed" | "not compared" | "failed";
  note?: string;
  ms: number;
}

/** How often somebody gave the same decision as the reference. */
export interface Score {
  agreed: number;
  compared: number;
  failed: number;
}

export interface MeasuredModel extends Score {
  name: string;
  /** the answers it is compared with are its own, so agreeing says only that it repeats itself */
  self?: boolean;
  provider?: string;
  model?: string;
  /** what one answer took, on average, where the price is known */
  usdEach?: number;
  /** what was taken from the budget for one answer whose price nobody knows */
  countedEach?: number;
  onPlan?: boolean;
  free?: boolean;
  /** the time of the middle answer */
  ms?: number;
  /** why it left before the end */
  out?: string;
}

export interface Measured {
  at: string;
  cell: string;
  step: string;
  /** what "the same decision" is measured against, in words */
  reference: string;
  models: MeasuredModel[];
  /** the answers given in the runs, when the reference is a model */
  then?: Score;
  /** the step's own code path, when it has one: free, and at once */
  code?: Score;
  cases: { at: string; runId: string; answers: Record<string, MeasuredAnswer> }[];
  spend: TotalSpend;
  /** why it ended before the last question */
  stopped?: string;
}

export interface MeasureOptions {
  manifest: CellManifest;
  step: StepDef;
  cases: Case[];
  contenders: Contender[];
  /** the name of the one whose answers are the measure. Absent = the answers given in the runs */
  reference?: string;
  /** what the whole trial may take */
  maxUsd: number;
  budget: BudgetPort;
  clock: ClockPort;
  journal: JournalPort;
  config: Record<string, unknown>;
  paths: StepContext["paths"];
  corrections?: () => Corrections;
  /** the step's code path */
  code?: StepFn;
}

const taken = (s: Spend): number => (s.costUsd ?? 0) + (s.countedUsd ?? 0);
const cents = (n: number): number => Math.round(n * 1e6) / 1e6;

function check(o: MeasureOptions): void {
  const where = `${o.manifest.name}/${o.step.name}`;
  if (!asksModel(o.step)) throw new Error(`${where} asks no model, so there is nothing to measure`);
  if (o.step.mcp_tools?.length) throw new Error(`${where} works in outside services (${o.step.mcp_tools.join(", ")}), and a trial would do there again what the run has done`);
  if (!o.contenders.length) throw new Error("there is no model to ask");
  if (!o.cases.length) throw new Error(`there are no questions of ${where} yet: they are kept from its runs`);
  if (o.reference !== undefined && !o.contenders.some((c) => c.name === o.reference)) throw new Error(`the reference has to be one of the models asked: ${o.contenders.map((c) => c.name).join(", ")}, and it is "${o.reference}"`);
}

export async function measure(o: MeasureOptions): Promise<Measured> {
  check(o);
  const { manifest, contenders } = o;
  const { files_to: _notWritten, ...step } = o.step;
  const started = o.clock.now();
  const at = new Date(started).toISOString();
  const table: Measured["cases"] = o.cases.map((c) => ({ at: c.at, runId: c.runId, answers: {} }));
  const out = new Map<string, string>();
  let spend: TotalSpend = { costUsd: 0 };
  let stopped: string | undefined;
  const aside = mkdtempSync(join(tmpdir(), "measure-"));

  /** One model, one question. Its price is in `spend` before this returns, whatever happened. */
  const ask = async (c: Contender, i: number, capUsd: number): Promise<void> => {
    const k = o.cases[i]!;
    const run = makeAiExecutor({ model: c.port, budget: o.budget, capUsd, cellName: `${manifest.name}:${MEASURE_STEP}`, cwd: o.paths.cellRoot, ...(o.corrections ? { corrections: o.corrections } : {}) });
    const ctx: StepContext = {
      runId: `${MEASURE_STEP}:${at}:${c.name}:${k.runId}`,
      spent: 0,
      cell: manifest.name,
      workflow: manifest.workflow,
      type: k.type,
      input: k.input,
      state: k.state,
      ...(k.trust ? { trust: k.trust } : {}),
      config: o.config,
      paths: { ...o.paths, cellOut: aside, cellRuns: aside },
    };
    const t0 = o.clock.now();
    const put = (a: Omit<MeasuredAnswer, "ms">): void => {
      table[i]!.answers[c.name] = { ...a, ms: o.clock.now() - t0 };
      spend = addSpend(spend, spendFields(a));
    };
    let r: StepResult;
    try {
      r = await run(step, ctx);
    } catch (e) {
      if (e instanceof RunStopped) {
        stopped ??= e.message;
        return;
      }
      const why = hideSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300);
      const { cause } = e as Error;
      put({ said: "failed", note: why, ...(e instanceof ModelStepFailed ? e.settled.spend : {}) });
      if (cause instanceof ModelFailure && cause.retryAfterMs !== undefined) out.set(c.name, why);
      return;
    }
    if (r.needsHuman !== undefined) return put({ said: "failed", note: hideSecrets(r.needsHuman).slice(0, 300), ...spendFields(r) });
    put({ said: "not compared", text: (r.output as { text: string }).text, ...(r.model ? { model: r.model } : {}), ...spendFields(r) });
  };

  const cap = manifest.budget?.max_usd_per_run ?? 0;
  const paid = contenders.filter((c) => !c.port.own);
  const own = contenders.filter((c) => c.port.own);

  const sideBySide = async (): Promise<void> => {
    let left = o.maxUsd;
    let dearest = 0;
    for (let i = 0; i < table.length && stopped === undefined; i++) {
      const still = paid.filter((c) => !out.has(c.name));
      if (!still.length) return;
      if (left <= 0 || dearest > left) {
        stopped = `the ${usd(o.maxUsd)} this trial may take was enough for ${i} of ${table.length} questions`;
        return;
      }
      await Promise.all(still.map((c) => ask(c, i, Math.min(cap, left / still.length))));
      const took = still.reduce((sum, c) => sum + taken(table[i]!.answers[c.name] ?? {}), 0);
      left -= took;
      dearest = Math.max(dearest, took);
    }
  };
  const inTurn = async (): Promise<void> => {
    for (const c of own) for (let i = 0; i < table.length && !out.has(c.name); i++) await ask(c, i, cap);
  };

  try {
    await Promise.all([sideBySide(), inTurn()]);
  } finally {
    rmSync(aside, { recursive: true, force: true });
  }

  /** The decision to compare with, for one question; undefined = the reference itself has none. */
  const truth = o.cases.map((c, i) => {
    if (o.reference === undefined) return c.output;
    const { text } = table[i]!.answers[o.reference] ?? {};
    return text === undefined ? undefined : { text };
  });
  const compare = (i: number, answer: unknown): Pick<MeasuredAnswer, "said" | "note"> => {
    if (!step.compare || truth[i] === undefined) return { said: "not compared" };
    const { matched, note } = judge(step, truth[i], answer, { names: [o.reference ?? "then", "this answer"], values: true });
    return { said: matched === undefined ? "not compared" : matched ? "agreed" : "differed", ...(note ? { note } : {}) };
  };
  table.forEach((row, i) => {
    for (const a of Object.values(row.answers)) if (a.text !== undefined) Object.assign(a, compare(i, { text: a.text }));
  });

  const then = [...new Set(o.cases.map((c) => c.model))];
  const result: Measured = {
    at,
    cell: manifest.name,
    step: step.name,
    reference: o.reference ?? `the answers given then${then.some(Boolean) ? ` (${then.map((m) => m ?? "not known").join(", ")})` : ""}`,
    models: contenders.map((c) => {
      const s = summary(c, table, out.get(c.name));
      const self = o.reference !== undefined ? c.name === o.reference : then.length === 1 && s.model !== undefined && then[0] === s.model;
      return { ...s, ...(self ? { self } : {}) };
    }),
    ...(o.reference !== undefined ? { then: score(o.cases.map((c, i) => compare(i, c.output))) } : {}),
    ...(o.code ? { code: await codeScore(o, truth) } : {}),
    cases: table,
    spend,
    ...(stopped !== undefined ? { stopped } : {}),
  };
  saveJson(join(o.paths.cellOut, "measured", `${step.name}.json`), result);
  const words = result.models.map((m) => (m.compared ? `${m.name} ${m.agreed} of ${m.compared}` : m.name));
  o.journal.append({ runId: `${MEASURE_STEP}:${at}`, cell: manifest.name, step: MEASURE_STEP, executor: "ai", ms: o.clock.now() - started, outputHash: "", status: "ok", ...spendFields(spend), note: `${step.name}, ${table.length} question(s): ${words.join(" · ")}` });
  return result;
}

/** What a page shows of the last trial of each step: the counts, and no word of anybody's letters. */
export interface MeasuredSummary extends Omit<Measured, "cases"> {
  cases: number;
}

export function measuredSummaries(cellOut: string): MeasuredSummary[] {
  const dir = join(cellOut, "measured");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort() : [];
  return files.map((f) => {
    const m = loadJson<Measured>(join(dir, f), {} as Measured);
    return { ...m, cases: m.cases.length };
  });
}

const score = (rows: { said: string }[]): Score => {
  const count = (said: string): number => rows.filter((r) => r.said === said).length;
  return { agreed: count("agreed"), compared: count("agreed") + count("differed"), failed: count("failed") };
};

function summary(c: Contender, table: Measured["cases"], out: string | undefined): MeasuredModel {
  const answers = table.flatMap((r) => r.answers[c.name] ?? []);
  const known = answers.filter((a) => a.costUsd !== undefined);
  const unknown = answers.filter((a) => a.countedUsd);
  const total = known.reduce((sum, a) => sum + a.costUsd!, 0);
  const onPlan = answers.some((a) => a.onPlan);
  const given = answers.filter((a) => a.text !== undefined);
  const times = given.map((a) => a.ms).sort((a, b) => a - b);
  const model = given.find((a) => a.model)?.model;
  return {
    name: c.name,
    ...(c.port.provider ? { provider: c.port.provider } : {}),
    ...(model ? { model } : {}),
    ...score(answers),
    ...(total ? { usdEach: cents(total / known.length) } : {}),
    ...(unknown.length ? { countedEach: cents(unknown.reduce((sum, a) => sum + a.countedUsd!, 0) / unknown.length) } : {}),
    ...(onPlan ? { onPlan } : {}),
    ...(known.length && !total && !onPlan && !unknown.length ? { free: true } : {}),
    ...(times.length ? { ms: times[Math.floor(times.length / 2)]! } : {}),
    ...(out !== undefined ? { out } : {}),
  };
}

async function codeScore(o: MeasureOptions, truth: unknown[]): Promise<Score> {
  const cases = o.cases.map((c, i) => ({ ...c, output: truth[i] })).filter((c) => c.output !== undefined);
  return score(await rehearse({ manifest: o.manifest, step: o.step, cases, code: o.code!, config: o.config, paths: o.paths }));
}
