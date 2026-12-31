// The step engine — workflow-as-data made code.
//
// A cell's workflow is a list in a TOML file; this runs it generically. Four executors — ai, code,
// replay, shadow — plus a worker, which is a code step living in another process and another
// language, and a tool, which is one call to an outside service. Mimicry is flipping one word in the
// manifest; nothing else changes.
//
// The line that matters most is not any of the executors. It is the evidence check after them:
// whatever a step (or the model inside it) claims, the artifacts on disk decide. A claimed-but-
// missing file is needs_human, never ok. v1 broke that twice out of politeness; here it is not a
// policy but the only code path that can produce a success.
import { compareOutputs, type CompareWords } from "./compare.js";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { ClockPort, JournalPort } from "@stem-cell/medium";
import { join } from "node:path";
import { casesKept, questionOf, type CaseStore } from "./cases.js";
import type { Corrections } from "./corrections.js";
import { actsOnce, asksModel, parseWhen } from "./manifest.js";
import type { CellManifest, StepDef } from "./manifest.js";
import { collect, loadJson, saveJson } from "@stem-cell/medium";
import { CellFault, NoAnswer, RunStopped, SPINE_CODES, codeForError, emitDtc } from "./diagnostics.js";
import { canaryVerdict, shouldSample, type Quarantine } from "./canary.js";
import { ModelStepFailed } from "./executors.js";
import type { KeptResult, Progress } from "./progress.js";
import type { Deed } from "./receipt.js";
import { wall } from "./sandbox.js";
import { addSpend, spendFields, type Spend, type TotalSpend } from "./spend.js";
import { low, readTrust, worst, type TrustLabel } from "./trust.js";

/** Throw this from a step for "a human must look". Everything else thrown means "failed". */
export class NeedsHuman extends Error {}

/** The lease ran out while this copy worked, or slept: the message is another copy's now. */
export class ClaimLost extends RunStopped {
  constructor() {
    super("the lease expired while this run was working, and another copy owns the message now — it stopped before it paid or did anything outside");
    this.name = "ClaimLost";
  }
}

export interface StepContext {
  runId: string;
  /** Which message this is. A retry has a new `runId` and the same key, so a step can recognise its own earlier try. */
  messageKey?: string;
  cell: string;
  /** the chain this cell belongs to, when it names one */
  workflow?: string | undefined;
  /**
   * The type of the envelope that started this run.
   *
   * A cell with two inlets needs it, and the alternative is worse: v2's cells branched on the type in
   * their own drain loops, and the v3 port of task-intake first tried to guess it from the SHAPE of the
   * payload — which silently mistook a human's reply for a chat message and let the wire's dedupe eat a
   * deliberate restart. A fact this load-bearing is given, not inferred.
   */
  type: string;
  /** The story this run is part of: the same for everything that came from one first message (EmitRequest.trace). */
  trace?: string;
  /** who sent the message: a worker, or "invoke" for a person or a page */
  source?: string;
  /** the run that sent it, when a worker did */
  cause?: string;
  /**
   * Does anybody wait for this process: another message, or somebody who has asked it to end? A step that only sits and
   * listens to the outside looks here now and then, and stops listening.
   */
  hurry?: () => boolean;
  /** the envelope payload — the input to the whole run */
  input: Record<string, unknown>;
  /** outputs of the steps that already ran: state[stepName] = output */
  state: Record<string, unknown>;
  /** this cell's merged configuration (four layers) */
  config: Record<string, unknown>;
  /** where this instance keeps things — a step never computes a path from __dirname */
  paths: { cellRoot: string; cellOut: string; cellRuns: string; instanceRoot: string };
  /**
   * What this run has cost so far, in dollars.
   *
   * A verifying step often wants to SHOW the number — the public demo exists to show it — and until now
   * the only honest answer it could give was zero, because the engine kept the figure to itself and the
   * step had nowhere to read it. Given rather than computed: a step that adds up its own costs would be a
   * step that can disagree with the ledger.
   */
  spent: number;
  /** and what was taken from the budget for calls whose price nobody knows. A page that shows `spent` alone says too little. */
  counted?: number;
  /** a subscription paid for a call of this run, so a `spent` of zero does not mean free */
  onPlan?: boolean;
  /** the label of this run so far: the message, then everything the steps read. Only goes down. */
  trust?: TrustLabel;
}

/** What every step result carries, whether it finished the work or handed it to a person. */
export interface StepResultBase extends Spend {
  /** files the step claims to have produced. Verified below; existence is the truth. */
  evidence?: string[];
  /** set by the ai executor: the answer cost more than the call was allowed, in the ledger's words */
  overCap?: string;
  /** what the step read, when it is worse than the message: `{ level: "low", reasons: ["…"] }`. It cannot raise. */
  trust?: TrustLabel;
  /** What this step has done outside, for the receipt (receipt.ts). Something the owner tells himself is no such thing. */
  did?: Deed | Deed[];
  /** set by the ai executor for a `shape_only` step: how much content the filter kept out of the prompt */
  shapeOnly?: { dropped: number; kept: number };
  /** set by the ai executor: the owner's corrections the model read before it answered */
  corrections?: string[];
  /** set by the ai executor: which model answered, and whose it is */
  model?: string;
  provider?: string;
  /** set by learned code, which wants to know: has the model, asked the same, given the same answer? */
  judged?: (right: boolean) => void;
}

/**
 * A step either produced something, or it is handing the work to a person.
 *
 * It used to be one shape with a required `output` and an optional `needsHuman`, which made the honest
 * form — "I could not do this, and here is why" — a type error, so ten cells wrote `return { needsHuman }`
 * and TypeScript never saw it. It never saw it because the genome layer had no typecheck at all
 * (2026-08-18); the day it got one, sixteen of the thirty-one errors were this single mistake in the type
 * rather than in the cells. A contract that makes the correct thing invalid will be violated, quietly and
 * everywhere.
 *
 * `needsHuman` is "a human must look, and here is why". The worker protocol has had it from the start; an
 * in-process module had to throw NeedsHuman instead, which meant importing layer 2 from inside a cell —
 * exactly what a cell is not allowed to do. Both contracts are the same shape now, and the reason survives
 * into the human inbox instead of being smuggled out as a deliberately missing file.
 */
export type StepResult =
  | (StepResultBase & { output: unknown; needsHuman?: undefined; askModel?: undefined })
  | (StepResultBase & { needsHuman: string; output?: unknown; askModel?: undefined })
  /**
   * "I am not sure about this one", with the reason: the engine puts the case to the model, with the step's own prompt,
   * and the model's answer is the step's output. So rules that settle nine cases of ten can work without the tenth.
   * `output` = what the code would have said, when it had an answer and no proof for it (ways.ts).
   */
  | (StepResultBase & { askModel: string; output?: unknown; needsHuman?: undefined });

export type StepFn = (step: StepDef, ctx: StepContext) => Promise<StepResult>;

export interface Executors {
  /** the model path */
  ai: StepFn;
  /** the code path — resolves module or worker */
  code: StepFn;
  /** the medium's own housekeeping, scheduled by declaration (executor "maintain") */
  maintain?: StepFn;
  /** a projection of the organism, asked for by declaration (executor "observe") */
  observe?: StepFn;
  /** one call to an outside service that this machine is connected to (executor "tool") */
  tool?: StepFn;
}

/** Run a crystallized step's acceptance command. Injectable so a test needs no shell. */
export type RunAcceptance = (command: string, cwd: string) => Verdict | Promise<Verdict>;

interface Verdict { ok: boolean; output: string }

const defaultRunAcceptance: RunAcceptance = async (command, cwd) => {
  // NODE_TEST_CONTEXT is scrubbed on purpose. A nested test runner inherits it, reports its result
  // to the PARENT runner instead of exiting non-zero, and the caller reads success — which means a
  // red cell would be accepted as green. Cost half a day in v2 to find.
  const { NODE_TEST_CONTEXT: _c, NODE_OPTIONS: _o, ...env } = process.env;
  // Not spawnSync: it stops every timer in this process, and the one that renews the message's lease is among them.
  try {
    const res = await collect(spawn(command, { cwd, shell: true, env, stdio: ["ignore", "pipe", "pipe"] }), { timeoutMs: 5 * 60_000, label: "the acceptance command" });
    return { ok: res.code === 0, output: `${res.stdout}${res.stderr}`.trim() };
  } catch (e) {
    return { ok: false, output: e instanceof Error ? e.message : String(e) };
  }
};

export interface EngineOptions {
  journal: JournalPort;
  clock: ClockPort;
  runAcceptance?: RunAcceptance;
  /** where an acceptance command runs — the cell root, normally */
  acceptanceCwd?: string;
  /** de-optimization record: crystallized steps currently routed back to the model */
  quarantine?: Quarantine;
  sample?: (rate: number, runId: string, step: string) => boolean;
  /** divergences on one input class before drift is confirmed and the step is quarantined */
  confirmAfter?: number;
  /** record-replay store path; required when any step uses executor "replay" */
  replayPath?: string;
  signature?: (step: StepDef, ctx: StepContext) => string;
  /** what earlier tries of this message have got done. Absent = every run starts from its first step */
  progress?: Progress;
  /** does this copy still own the message? Asked before money is spent and before an outside action */
  stillOurs?: () => boolean;
  /** where the model's answers are kept for trying a code path on them. Absent = they are not */
  cases?: CaseStore;
  /** writes the receipts of what a step has done outside, and says where they are */
  receipts?: (step: string, deeds: Deed[], ctx: StepContext, spent: Spend) => string[];
  /** steps with code that this machine has learned: which version of it runs (learned.ts) */
  learned?: ReadonlyMap<string, { version: number }>;
  /** has that code stopped giving the model's answers? Asked when a check has just differed */
  drifted?: (step: string) => boolean;
  /** a check has just agreed */
  agreed?: (step: string) => void;
}

export interface StepOutcome extends Spend {
  name: string;
  executor: StepDef["executor"];
  ms: number;
  outputHash: string;
  /** "skipped": the step's declared `when` did not hold, so it never ran — a fact of its own, because
   *  calling it "ok" would let a cost or stability report count work that did not happen. */
  status: "ok" | "failed" | "needs_human" | "skipped";
  /** why a step was skipped, in the words of its own declaration */
  note?: string;
  shadowMatched?: boolean;
  /** the model's answer is one that must not get lost (`compare.dear`), and the code has given another one */
  lost?: true;
  replayed?: boolean;
  /** taken over from an earlier try of the same message; what it cost stands in that try's line */
  resumed?: boolean;
  /** the code path said it was not sure, and the answer is the model's */
  unsure?: boolean;
  /** the code path is one that this machine has learned, and this is its version */
  learned?: number;
  /** the owner's corrections the model read. The run record keeps the words, the journal only their number */
  corrections?: string[];
  /** which model answered, and whose it is */
  model?: string;
  provider?: string;
}

export interface RunOutcome extends TotalSpend {
  status: "ok" | "failed" | "needs_human";
  steps: StepOutcome[];
  evidence: string[];
  error?: string;
}

/**
 * Did the code path agree with the model? By the step's `compare` block when it has one — the decision,
 * field by field — and by hash otherwise. `matched: undefined` = nothing was compared: not a verdict.
 */
export function judge(step: StepDef, aiOutput: unknown, codeOutput: unknown, words?: CompareWords): { matched: boolean | undefined; lost?: true; note?: string } {
  if (!step.compare) return { matched: hashOutput(codeOutput) === hashOutput(aiOutput) };
  const r = compareOutputs(step.compare, aiOutput, codeOutput, words);
  return { matched: r.matched, ...(r.lost ? { lost: r.lost } : {}), ...(r.matched === false ? { note: `differs: ${r.differing.join(", ")}`.slice(0, 200) } : {}) };
}

export const hashOutput = (v: unknown): string =>
  createHash("sha256").update(JSON.stringify(v) ?? "undefined").digest("hex").slice(0, 16);

/** What a recorded answer is found by: the step, its input and, when there are any, the owner's corrections. */
export const signatureOf = (step: StepDef, ctx: StepContext, said?: Corrections): string =>
  createHash("sha256").update(`${step.name}\n${JSON.stringify(ctx.input)}${said?.problem || said?.lines.length ? `\n${JSON.stringify(said)}` : ""}`).digest("hex");

/** `trust` = the label of the run that produced the output. An entry without one is low. */
type ReplayStore = Record<string, { output: unknown; evidence?: string[]; trust?: TrustLabel }>;

/**
 * The number a `when` path asks about.
 *
 * An array or a string answers with its LENGTH, because the question a precondition asks is "is there
 * anything here". Anything absent answers 0, so "no key" and "empty list" agree — which is the whole
 * reason this is a declaration and not a hand-written `if` in every cell that ever pays a model.
 */
function measure(ctx: StepContext, path: string): number {
  const [root, ...rest] = path.split(".");
  let cursor: unknown =
    root === "input" ? ctx.input : root === "state" ? ctx.state : root === "config" ? ctx.config : undefined;
  for (const key of rest) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") return 0;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  if (cursor === null || cursor === undefined) return 0;
  if (Array.isArray(cursor) || typeof cursor === "string") return cursor.length;
  if (typeof cursor === "number") return cursor;
  if (typeof cursor === "boolean") return cursor ? 1 : 0;
  return Object.keys(cursor as object).length;
}

function whenHolds(step: StepDef, ctx: StepContext): { run: true } | { run: false; why: string } {
  if (!step.when) return { run: true };
  const cond = parseWhen(step.when);
  // An unparseable condition never reaches here — the manifest refuses to exist — but if it somehow did,
  // the safe answer is to RUN and let the step decide, not to silently skip work.
  if (!cond) return { run: true };
  const actual = measure(ctx, cond.path);
  const ok =
    cond.op === ">" ? actual > cond.value
    : cond.op === ">=" ? actual >= cond.value
    : cond.op === "<" ? actual < cond.value
    : cond.op === "<=" ? actual <= cond.value
    : cond.op === "==" ? actual === cond.value
    : actual !== cond.value;
  return ok ? { run: true } : { run: false, why: `${cond.path} is ${actual}, and this step runs when ${step.when}` };
}

/**
 * Run a crystallized step's own acceptance command on a sample of its runs. Returns whether it passed, or
 * undefined when it was not run. A red one raises a trouble code and takes the compiled path out of use.
 */
async function guardByAcceptance(manifest: CellManifest, step: StepDef, ctx: StepContext, opts: EngineOptions, inputHash: string): Promise<boolean | undefined> {
  if (!step.acceptance || !opts.quarantine) return undefined;
  const sampler = opts.sample ?? shouldSample;
  if (!sampler(1 / (step.acceptance_every ?? 20), ctx.runId, `${step.name}:acceptance`)) return undefined;
  const check = await (opts.runAcceptance ?? defaultRunAcceptance)(step.acceptance, opts.acceptanceCwd ?? process.cwd());
  if (check.ok) return true;
  emitDtc(opts.journal, {
    code: SPINE_CODES.CANARY_DIVERGENCE,
    cell: manifest.name,
    step: step.name,
    runId: ctx.runId,
    freeze: { executor: step.executor, inputHash, note: `acceptance regression: ${check.output.slice(0, 160)}` },
  });
  opts.quarantine.add({
    cell: manifest.name,
    step: step.name,
    since: new Date(opts.clock.now()).toISOString(),
    reason: `acceptance regression: ${step.acceptance}`,
  });
  return false;
}

/** Nobody but a person can tell now, and the person has to know what to look for. */
const unknownEnd = (step: string, how: string): string => `"${step}" acts outside, and ${how} — look whether it happened. Nothing was repeated, and it will not start again by itself`;

/** How many messages a step put into `emit` — asked only of a step that hands its run to a person. */
function unsentMessages(output: unknown): number {
  if (!output || typeof output !== "object" || !("emit" in output) || !output.emit) return 0;
  return Array.isArray(output.emit) ? output.emit.length : 1;
}

/** Whose answer stands behind the step. A replay or a resumed step asked nobody. */
const whoAnswered = (a: StepResult | undefined): Pick<StepOutcome, "model" | "provider"> => ({ ...(a?.model ? { model: a.model } : {}), ...(a?.provider ? { provider: a.provider } : {}) });

/** `record = "output"`: keep what a step concluded on disk, whether or not anything is emitted. */
function recordOutput(step: StepDef, ctx: StepContext, output: unknown, nowMs: number): string {
  const file = join(ctx.paths.cellOut, "records", step.name, `${ctx.runId.replace(/[^\w.-]+/g, "_").slice(-120)}.json`);
  saveJson(file, { runId: ctx.runId, cell: ctx.cell, step: step.name, at: new Date(nowMs).toISOString(), output });
  return file;
}

export async function runSteps(manifest: CellManifest, executors: Executors, ctx: StepContext, opts: EngineOptions): Promise<RunOutcome> {
  // The label lives here. A step sees it and cannot write it: assigning ctx.trust throws.
  const seal = (t: TrustLabel): TrustLabel => Object.freeze({ level: t.level, reasons: Object.freeze([...t.reasons]) as string[] });
  let label = ctx.trust && seal(ctx.trust);
  if (label) Object.defineProperty(ctx, "trust", { get: () => label, enumerable: true, configurable: false });
  /** the label once this step is done */
  const after = (from: TrustLabel, step: StepDef, result: StepResult): TrustLabel => {
    let t = from;
    if (result.trust !== undefined) t = worst(t, readTrust(result.trust));
    if (step.tools?.length || step.mcp_tools?.length) t = worst(t, low(`model-read-outside:${manifest.name}/${step.name}`));
    if (step.executor === "observe") t = worst(t, low(`read-other-runs:${manifest.name}/${step.name}`));
    return t;
  };
  const steps: StepOutcome[] = [];
  const evidence: string[] = [];
  // What this copy spent is what the receipt says. What the whole run took is what its cap counts, and that includes
  // the steps an earlier copy had paid for before it died.
  let own: TotalSpend = { costUsd: 0 };
  let whole: TotalSpend = { costUsd: 0 };
  const count = (s: Spend): void => {
    own = addSpend(own, s);
    whole = addSpend(whole, s);
  };
  // the input-class signature: the grouping key for a trouble code's pending→confirmed state
  const inputHash = hashOutput(ctx.input);
  const now = () => opts.clock.now();
  const run = { runId: ctx.runId, ...(ctx.messageKey !== undefined && ctx.messageKey !== ctx.runId ? { key: ctx.messageKey } : {}) };
  const trouble = (step: StepDef, code: string, note: string): void =>
    emitDtc(opts.journal, { code, cell: manifest.name, step: step.name, runId: ctx.runId, freeze: { executor: step.executor, inputHash, costUsd: own.costUsd, note } });
  const stopped = (e: RunStopped): RunStopped => {
    e.soFar = { steps, evidence, ...own };
    return e;
  };

  for (const step of manifest.steps) {
    const t0 = now();
    ctx.spent = whole.costUsd;
    ctx.counted = whole.countedUsd ?? 0;
    ctx.onPlan = whole.onPlan ?? false;

    // The precondition, before anything can cost anything. A skipped step is recorded as skipped —
    // never as ok — because "it did not need to run" and "it ran and produced nothing" are different
    // facts, and the second one is what a cost report should never invent.
    const gate = whenHolds(step, ctx);
    if (!gate.run) {
      const skipped: StepOutcome = { name: step.name, executor: step.executor, ms: now() - t0, outputHash: "", status: "skipped", note: gate.why };
      steps.push(skipped);
      opts.journal.append({ ...run, cell: ctx.cell, step: step.name, executor: step.executor, ms: skipped.ms, outputHash: "", status: "skipped", note: gate.why });
      continue;
    }

    let result: StepResult;
    let shadowMatched: boolean | undefined;
    let lost: true | undefined;
    let shadowNote: string | undefined;
    /** why the code path was not sure, in its own words */
    let unsure: string | undefined;
    let referenceHash: string | undefined;
    /** a canary's model call: real money, though its answer is only compared */
    let reference: Spend = {};
    /** what the code had said, where the model's answer was taken in its place */
    let codeHash: string | undefined;
    let replayed = false;
    let canaryRun = false;
    let acceptance: boolean | undefined;
    // De-optimized: drift was confirmed here, so the compiled path is not trusted until a
    // human clears it. The manifest still says `code` — trust was withdrawn, intent was not.
    const deoptimized = step.executor === "code" && Boolean(opts.quarantine?.has(manifest.name, step.name));
    const act = opts.progress !== undefined && actsOnce(step, ctx.type);
    const question = opts.cases && casesKept(step) > 0 ? questionOf(ctx) : undefined;
    let answer: StepResult | undefined;
    /** What the model says to the same question. Code that had an answer and did not dare to give it is told as well. */
    const compared = (code: StepResult, ai: StepResult): ReturnType<typeof judge> => {
      if (ai.needsHuman || (code.askModel !== undefined && code.output === undefined)) return { matched: undefined };
      const r = judge(step, ai.output, code.output);
      if (r.matched !== undefined) code.judged?.(r.matched);
      return r;
    };
    const model: StepFn = async (s, c) => {
      const said = await executors.ai(s, c);
      if (!said.needsHuman) answer = said;
      return said;
    };

    /** The work goes to a person: said in the journal, in a trouble code and in the outcome, in the same words. */
    const handOver = (code: string, note: string, error: string, gave: { output?: unknown; spend?: Spend } = {}): RunOutcome => {
      const outcome: StepOutcome = {
        name: step.name,
        executor: step.executor,
        ms: now() - t0,
        outputHash: hashOutput(gave.output),
        status: "needs_human",
        ...spendFields(gave.spend ?? {}),
      };
      steps.push(outcome);
      opts.journal.append({ ...run, cell: manifest.name, step: step.name, ...outcome, note });
      trouble(step, code, note);
      return { status: "needs_human", steps, evidence, ...own, error };
    };

    let kept = opts.progress?.reuse(step.name, ctx);
    if (!kept && (act || deoptimized || asksModel(step)) && opts.stillOurs && !opts.stillOurs()) throw stopped(new ClaimLost());
    if (!kept && act) {
      const began = opts.progress!.begin(step.name);
      if (began === "lost") throw stopped(new ClaimLost());
      if (began === "unknown") {
        const reason = unknownEnd(step.name, "an earlier try died in the middle of it");
        return handOver(SPINE_CODES.NEEDS_HUMAN, reason.slice(0, 200), reason);
      }
      if (began !== "go") kept = began;
    }

    if (kept) whole = addSpend(whole, kept.spend ?? {});

    try {
      if (kept) result = { output: kept.output, evidence: kept.evidence, ...(kept.trust ? { trust: kept.trust } : {}), ...(kept.did ? { did: kept.did } : {}) };
      else switch (step.executor) {
        case "ai":
          result = await model(step, ctx);
          break;

        case "maintain": {
          // Nothing here is a decision — the manifest named the action and the medium performs it. A
          // medium that cannot do the housekeeping a cartridge schedules must say so, not skip it
          // silently: an organism that quietly stops forgetting is an organism whose disk fills up.
          if (!executors.maintain) throw new Error(`step "${step.name}": this runtime binds no maintenance executor`);
          result = await executors.maintain(step, ctx);
          break;
        }

        case "observe": {
          // Reading the organism is layer 2's, because the projections are. A cell gets the answer as
          // data and never learns where the journal lives or what shape it has on disk.
          if (!executors.observe) throw new Error(`step "${step.name}": this runtime binds no observation executor`);
          result = await executors.observe(step, ctx);
          break;
        }

        case "tool":
          if (!executors.tool) throw new Error(`step "${step.name}": this runtime has no way to outside services`);
          result = await executors.tool(step, ctx);
          break;

        case "code": {
          if (deoptimized) {
            result = await model(step, ctx);
            break;
          }
          // The free guard first. A canary asks the model whether it agrees; this asks reality. It
          // costs nothing, so it can run far more often — and a deterministic test that fails is not
          // a flake to be confirmed. It failed.
          acceptance = await guardByAcceptance(manifest, step, ctx, opts, inputHash);
          const rate = step.canary ?? 0;
          const sampler = opts.sample ?? shouldSample;
          if (rate > 0 && step.prompt && sampler(rate, ctx.runId, step.name)) {
            // The code path is still production truth; the model is only the reference.
            const [codeRes, aiRes] = await Promise.allSettled([executors.code(step, ctx), model(step, ctx)]);
            if (codeRes.status === "fulfilled" && codeRes.value.askModel !== undefined) {
              if (aiRes.status === "rejected") throw aiRes.reason;
              unsure = codeRes.value.askModel;
              result = aiRes.value;
              compared(codeRes.value, result);
              break;
            }
            reference = aiRes.status === "fulfilled" ? spendFields(aiRes.value) : aiRes.reason instanceof ModelStepFailed ? aiRes.reason.settled.spend : {};
            if (codeRes.status === "rejected") throw codeRes.reason;
            result = codeRes.value;
            canaryRun = true;
            // a model that was not asked, because the run had used up its cap, said nothing to compare with
            if (aiRes.status === "fulfilled" && !aiRes.value.needsHuman) {
              referenceHash = hashOutput(aiRes.value.output);
              ({ matched: shadowMatched, lost, note: shadowNote } = compared(codeRes.value, aiRes.value));
              // The code was about to lose something, and the model has just said so: this time its answer counts.
              if (lost) [result, reference, codeHash] = [aiRes.value, {}, hashOutput(result.output)];
            }
            break;
          }
          result = await executors.code(step, ctx);
          if (result.askModel !== undefined) {
            if (!step.prompt) throw new Error(`"${step.name}" asks the model (${result.askModel}) and has no prompt to ask it with`);
            unsure = result.askModel;
            const code = result;
            result = await model(step, ctx);
            compared(code, result);
          }
          break;
        }

        case "replay": {
          if (!opts.replayPath) throw new Error(`step "${step.name}": executor replay needs opts.replayPath`);
          const sig = (opts.signature ?? signatureOf)(step, ctx);
          const store = loadJson<ReplayStore>(opts.replayPath, {});
          const hit = store[sig];
          if (hit) {
            result = { output: hit.output, trust: readTrust(hit.trust), ...(hit.evidence !== undefined ? { evidence: hit.evidence } : {}) };
            replayed = true;
          } else {
            result = await model(step, ctx);
            if (result.needsHuman) break; // not an answer, so not a recording
            store[sig] = {
              output: result.output,
              trust: after(label ?? low("unlabelled"), step, result),
              ...(result.evidence !== undefined ? { evidence: result.evidence } : {}),
            };
            saveJson(opts.replayPath, store);
          }
          break;
        }

        case "shadow": {
          // ai stays the truth; code runs alongside and is judged. Promotion needs a clean window,
          // and this comparison stream is exactly what that decision reads.
          const [aiRes, codeRes] = await Promise.allSettled([model(step, ctx), executors.code(step, ctx)]);
          if (aiRes.status === "rejected") throw aiRes.reason;
          result = aiRes.value;
          if (result.needsHuman) break; // the model was not asked: there is nothing to judge the draft against
          if (codeRes.status === "fulfilled") {
            unsure = codeRes.value.askModel;
            const r = compared(codeRes.value, aiRes.value);
            if (unsure === undefined) ({ matched: shadowMatched, lost, note: shadowNote } = r);
          } else {
            shadowMatched = false;
            shadowNote = `code path threw: ${(codeRes.reason instanceof Error ? codeRes.reason.message : String(codeRes.reason)).slice(0, 160)}`;
          }
          break;
        }
      }
    } catch (e) {
      // A refusal is not a step that went wrong — it is the brake working, and it must reach the caller as a
      // REFUSAL. Swallowing it here made this catch record "failed": the attempt was consumed, a trouble code
      // was raised, and a message the organism simply could not afford yet was on its way to the dead letters.
      // Found by porting v2's "anabiosis, not overdraft" test. The model's provider saying "later" is the same, and a
      // service that cannot be reached: nothing has left, so the action has not begun.
      if (e instanceof RunStopped) {
        if (act) opts.progress!.didNotHappen(step.name);
        throw stopped(e);
      }
      // Whoever ended without an answer said nothing at all, also not "I did not do it".
      const silent = act && e instanceof NoAnswer;
      const person = silent || e instanceof NeedsHuman;
      const said = e instanceof Error ? e.message : String(e);
      const message = said + wall(manifest.name, said, [ctx.paths.instanceRoot, ctx.paths.cellRoot]);
      const error = silent ? unknownEnd(step.name, `${e.who} gave no answer (${message.slice(0, 80)})`) : message;
      const settled = e instanceof ModelStepFailed ? e.settled : undefined;
      const spend = addSpend(settled?.spend ?? {}, reference);
      count(spend);
      if (act && !person) opts.progress!.didNotHappen(step.name);
      if (settled?.overCap) trouble(step, SPINE_CODES.BUDGET_EXCEEDED, settled.overCap);
      if (person) return handOver(SPINE_CODES.NEEDS_HUMAN, error.slice(0, 200), error, { spend });
      // Failures land in the journal too — a dashboard that only sees successes is a liar.
      const note = error.slice(0, 200);
      const outcome: StepOutcome = { name: step.name, executor: step.executor, ms: now() - t0, outputHash: "", status: "failed", ...spend };
      steps.push(outcome);
      opts.journal.append({ ...run, cell: manifest.name, step: step.name, ...outcome, note });
      const undeclared = e instanceof CellFault && manifest.codes.length > 0 && !manifest.codes.some((c) => c.code === e.code);
      trouble(step, codeForError(e), undeclared ? `${note} (undeclared domain code)`.slice(0, 200) : note);
      return { status: "failed", steps, evidence, ...own, error };
    }

    // The label goes down with what was read. A model step that may open files or call a service read
    // something the engine did not see, so it lowers the run whether or not anybody says so.
    if (label) label = seal(after(label, step, result));

    const spend = addSpend(spendFields(result), reference);
    count(spend);
    if (result.overCap) trouble(step, SPINE_CODES.BUDGET_EXCEEDED, result.overCap);

    // Before anything else: what has left is a fact, however this run ends. A step taken over from an earlier try may
    // have died just before this line, and the same action is the same file.
    const deeds = [result.did ?? (act && !result.needsHuman ? { what: ctx.type, to: "?", content: ctx.input } : [])].flat();
    const receipts = replayed ? [] : (opts.receipts?.(step.name, deeds, ctx, whole) ?? []);

    // A step may hand the run to a person on purpose, with a reason. Same shape as a worker's
    // needsHuman, so moving a step in or out of process changes nothing about how it says this.
    if (result.needsHuman) {
      // Such a run announces nothing. A step that returns messages as well believes they were sent; two workers
      // did, and the listings they had kept were lost without a word (found 2026-12-22). So it is said out loud.
      const unsent = unsentMessages(result.output);
      const reason = unsent ? `${result.needsHuman.slice(0, 120)} — and ${unsent} message(s) this step wanted to send were NOT sent` : result.needsHuman;
      return handOver(SPINE_CODES.NEEDS_HUMAN, reason.slice(0, 200), reason, { output: result.output, spend });
    }

    const keeping = (files: string[]): KeptResult => ({ output: result.output, evidence: files, ...(label ? { trust: label } : {}), spend, ...(result.did ? { did: result.did } : {}) });
    // At once, before anything else can go wrong: from here on nobody may do it again.
    if (act && !kept) opts.progress!.done(step.name, keeping(result.evidence ?? []));

    // EVIDENCE WINS. The step may claim anything; the artifacts are the truth.
    const missing = [...(step.evidence ?? []), ...(result.evidence ?? [])].filter((p) => !existsSync(p));
    if (missing.length) {
      const list = missing.join(", ");
      return handOver(SPINE_CODES.SCHEMA_INVALID, `claimed evidence missing: ${list}`.slice(0, 200), `step "${step.name}" claimed evidence that does not exist: ${list}`, { output: result.output, spend });
    }

    const files = [...(result.evidence ?? []), ...receipts];

    // `record = "output"`: what a step concluded is kept on disk whether or not anything is emitted.
    // Declared once in the manifest instead of remembered by every author — the failure that taught this
    // was a triage cell whose verdicts vanished with an envelope it decided not to send (2026-08-19).
    if (step.record === "output" && !kept) files.push(recordOutput(step, ctx, result.output, now()));
    if (!act && !kept) opts.progress?.keep(step.name, keeping(files), ctx);
    if (question !== undefined && answer) {
      opts.cases!.keep(step, question, { runId: ctx.runId, type: ctx.type, output: answer.output, ...whoAnswered(answer), ...(answer.costUsd !== undefined ? { costUsd: answer.costUsd } : {}) });
    }
    evidence.push(...files);
    ctx.state[step.name] = result.output;
    const outcome: StepOutcome = {
      name: step.name,
      executor: step.executor,
      ms: now() - t0,
      outputHash: hashOutput(result.output),
      status: "ok",
      ...spend,
      ...(shadowMatched !== undefined ? { shadowMatched } : {}),
      ...(lost ? { lost } : {}),
      ...(replayed || kept ? { replayed: true } : {}),
      ...(kept ? { resumed: true } : {}),
      ...(unsure !== undefined ? { unsure: true } : {}),
      ...(opts.learned?.get(step.name)?.version ? { learned: opts.learned.get(step.name)!.version } : {}),
      ...(result.corrections ? { corrections: result.corrections } : {}),
      ...whoAnswered(answer),
    };
    steps.push(outcome);
    const asked = unsure === undefined ? undefined : `${step.executor === "shadow" ? "the draft was not sure" : "the model was asked"}: ${unsure}`.slice(0, 200);
    const note = result.overCap ?? shadowNote ?? asked;
    opts.journal.append({
      ...(note ? { note } : {}),
      // R7 is checkable from the journal, not just from a comment: a shape_only step records what the
      // filter removed, so "no content reached the model" can be audited after the fact.
      ...(result.shapeOnly ? { shapeOnly: true, valuesDropped: result.shapeOnly.dropped, valuesKept: result.shapeOnly.kept } : {}),
      ...run,
      cell: manifest.name,
      step: step.name,
      ...outcome,
      ...(result.corrections ? { corrections: result.corrections.length } : {}),
      ...(canaryRun ? { canary: true, inputHash } : {}),
      ...(acceptance !== undefined ? { acceptance: true, acceptanceOk: acceptance } : {}),
      ...(deoptimized && !kept ? { deoptimized: true } : {}),
    });

    // A trouble code is for a CRYSTALLIZED step that drifted (a canary caught it). A shadow step that
    // disagrees is a draft being measured: the model is still the truth, the miss is already in the journal
    // as shadowMatched=false with its note, and that stream is what the nurse reads. Raising a code on every
    // miss would turn "the draft is not ready yet" into an alarm (2026-12-17).
    if (shadowMatched === true && canaryRun) opts.agreed?.(step.name);
    if (shadowMatched === false && canaryRun) {
      emitDtc(opts.journal, {
        code: SPINE_CODES.CANARY_DIVERGENCE,
        cell: manifest.name,
        step: step.name,
        runId: ctx.runId,
        freeze: { executor: step.executor, inputHash, ...(referenceHash !== undefined ? { aiHash: referenceHash } : {}), codeHash: codeHash ?? outcome.outputHash },
      });
      // Confirmed drift de-optimizes a crystallized step: the next run asks the model again. One
      // divergence never does this — the reference is non-deterministic and will flake.
      if (opts.quarantine) {
        const verdict = canaryVerdict(opts.journal, manifest.name, step.name, { confirmAfter: opts.confirmAfter ?? 2 });
        if (verdict.confirmedOn !== undefined || opts.drifted?.(step.name)) {
          opts.quarantine.add({
            cell: manifest.name,
            step: step.name,
            since: new Date(now()).toISOString(),
            reason: `canary drift confirmed: ${verdict.diverged}/${verdict.compared} comparisons diverged`,
            ...(verdict.confirmedOn !== undefined ? { signature: verdict.confirmedOn } : {}),
          });
        }
      }
    }
  }

  return { status: "ok", steps, evidence, ...own };
}
