// The step engine — workflow-as-data made code.
//
// A cell's workflow is a list in a TOML file; this runs it generically. Four executors — ai, code,
// replay, shadow — plus a worker, which is a code step living in another process and another
// language. Mimicry is flipping one word in the manifest; nothing else changes.
//
// The line that matters most is not any of the executors. It is the evidence check after them:
// whatever a step (or the model inside it) claims, the artifacts on disk decide. A claimed-but-
// missing file is needs_human, never ok. v1 broke that twice out of politeness; here it is not a
// policy but the only code path that can produce a success.
import { compareOutputs } from "./compare.js";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { ClockPort, JournalPort } from "@stem-cell/medium";
import { join } from "node:path";
import { parseWhen } from "./manifest.js";
import type { CellManifest, StepDef } from "./manifest.js";
import { collect, loadJson, saveJson } from "@stem-cell/medium";
import { CellFault, SPINE_CODES, codeForError, emitDtc } from "./diagnostics.js";
import { canaryVerdict, shouldSample, type Quarantine } from "./canary.js";
import { BudgetRefused } from "./executors.js";
import { low, readTrust, worst, type TrustLabel } from "./trust.js";

/** Throw this from a step for "a human must look". Everything else thrown means "failed". */
export class NeedsHuman extends Error {}

export interface StepContext {
  runId: string;
  /** Which message this is. A retry has a new `runId` and the same key, so a step can recognise its own earlier try. */
  messageKey?: string;
  cell: string;
  workflow: string;
  /**
   * The type of the envelope that started this run.
   *
   * A cell with two inlets needs it, and the alternative is worse: v2's cells branched on the type in
   * their own drain loops, and the v3 port of task-intake first tried to guess it from the SHAPE of the
   * payload — which silently mistook a human's reply for a chat message and let the wire's dedupe eat a
   * deliberate restart. A fact this load-bearing is given, not inferred.
   */
  type: string;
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
  /** the label of this run so far: the message, then everything the steps read. Only goes down. */
  trust?: TrustLabel;
}

/** What every step result carries, whether it finished the work or handed it to a person. */
export interface StepResultBase {
  /** files the step claims to have produced. Verified below; existence is the truth. */
  evidence?: string[];
  costUsd?: number;
  /** what the step read, when it is worse than the message: `{ level: "low", reasons: ["…"] }`. It cannot raise. */
  trust?: TrustLabel;
  /** set by the ai executor for a `shape_only` step: how much content the filter kept out of the prompt */
  shapeOnly?: { dropped: number; kept: number };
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
  | (StepResultBase & { output: unknown; needsHuman?: undefined })
  | (StepResultBase & { needsHuman: string; output?: unknown });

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
}

export interface StepOutcome {
  name: string;
  executor: StepDef["executor"];
  ms: number;
  outputHash: string;
  /** "skipped": the step's declared `when` did not hold, so it never ran — a fact of its own, because
   *  calling it "ok" would let a cost or stability report count work that did not happen. */
  status: "ok" | "failed" | "needs_human" | "skipped";
  costUsd?: number;
  /** why a step was skipped, in the words of its own declaration */
  note?: string;
  shadowMatched?: boolean;
  replayed?: boolean;
}

export interface RunOutcome {
  status: "ok" | "failed" | "needs_human";
  steps: StepOutcome[];
  evidence: string[];
  costUsd: number;
  error?: string;
}

/**
 * Did the code path agree with the model? By the step's `compare` block when it has one — the decision,
 * field by field — and by hash otherwise. `matched: undefined` = nothing was compared: not a verdict.
 */
function judge(step: StepDef, aiOutput: unknown, codeOutput: unknown): { matched: boolean | undefined; note?: string } {
  if (!step.compare) return { matched: hashOutput(codeOutput) === hashOutput(aiOutput) };
  const r = compareOutputs(step.compare, aiOutput, codeOutput);
  return { matched: r.matched, ...(r.matched === false ? { note: `differs: ${r.differing.join(", ")}`.slice(0, 200) } : {}) };
}

export const hashOutput = (v: unknown): string =>
  createHash("sha256").update(JSON.stringify(v) ?? "undefined").digest("hex").slice(0, 16);

const defaultSignature = (step: StepDef, ctx: StepContext): string =>
  createHash("sha256").update(`${step.name}\n${JSON.stringify(ctx.input)}`).digest("hex");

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

/** How many messages a step put into `emit` — asked only of a step that hands its run to a person. */
function unsentMessages(output: unknown): number {
  if (!output || typeof output !== "object" || !("emit" in output) || !output.emit) return 0;
  return Array.isArray(output.emit) ? output.emit.length : 1;
}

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
  let costUsd = 0;
  // the input-class signature: the grouping key for a trouble code's pending→confirmed state
  const inputHash = hashOutput(ctx.input);
  const now = () => opts.clock.now();

  for (const step of manifest.steps) {
    const t0 = now();
    ctx.spent = costUsd;

    // The precondition, before anything can cost anything. A skipped step is recorded as skipped —
    // never as ok — because "it did not need to run" and "it ran and produced nothing" are different
    // facts, and the second one is what a cost report should never invent.
    const gate = whenHolds(step, ctx);
    if (!gate.run) {
      const skipped: StepOutcome = { name: step.name, executor: step.executor, ms: now() - t0, outputHash: "", status: "skipped", note: gate.why };
      steps.push(skipped);
      opts.journal.append({ runId: ctx.runId, cell: ctx.cell, step: step.name, executor: step.executor, ms: skipped.ms, outputHash: "", status: "skipped", note: gate.why });
      continue;
    }

    let result: StepResult;
    let shadowMatched: boolean | undefined;
    let shadowNote: string | undefined;
    let referenceHash: string | undefined;
    let replayed = false;
    let canaryRun = false;
    let deoptimized = false;
    let acceptance: boolean | undefined;

    try {
      switch (step.executor) {
        case "ai":
          result = await executors.ai(step, ctx);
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

        case "code": {
          // De-optimized: drift was confirmed here, so the compiled path is not trusted until a
          // human clears it. The manifest still says `code` — trust was withdrawn, intent was not.
          if (opts.quarantine?.has(manifest.name, step.name)) {
            result = await executors.ai(step, ctx);
            deoptimized = true;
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
            const [codeRes, aiRes] = await Promise.allSettled([executors.code(step, ctx), executors.ai(step, ctx)]);
            if (codeRes.status === "rejected") throw codeRes.reason;
            result = codeRes.value;
            canaryRun = true;
            if (aiRes.status === "fulfilled") {
              referenceHash = hashOutput(aiRes.value.output);
              ({ matched: shadowMatched, note: shadowNote } = judge(step, aiRes.value.output, codeRes.value.output));
              costUsd += aiRes.value.costUsd ?? 0; // the reference call is real money
            }
            break;
          }
          result = await executors.code(step, ctx);
          break;
        }

        case "replay": {
          if (!opts.replayPath) throw new Error(`step "${step.name}": executor replay needs opts.replayPath`);
          const sig = (opts.signature ?? defaultSignature)(step, ctx);
          const store = loadJson<ReplayStore>(opts.replayPath, {});
          const hit = store[sig];
          if (hit) {
            result = { output: hit.output, trust: readTrust(hit.trust), ...(hit.evidence !== undefined ? { evidence: hit.evidence } : {}) };
            replayed = true;
          } else {
            result = await executors.ai(step, ctx);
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
          const [aiRes, codeRes] = await Promise.allSettled([executors.ai(step, ctx), executors.code(step, ctx)]);
          if (aiRes.status === "rejected") throw aiRes.reason;
          result = aiRes.value;
          if (codeRes.status === "fulfilled") ({ matched: shadowMatched, note: shadowNote } = judge(step, aiRes.value.output, codeRes.value.output));
          else {
            shadowMatched = false;
            shadowNote = `code path threw: ${(codeRes.reason instanceof Error ? codeRes.reason.message : String(codeRes.reason)).slice(0, 160)}`;
          }
          break;
        }
      }
    } catch (e) {
      // A budget refusal is not a step that went wrong — it is the brake working, and it must reach the
      // caller as a REFUSAL. Swallowing it here made this catch record "failed": the attempt was
      // consumed, a trouble code was raised, and a message the organism simply could not afford yet was
      // on its way to the dead letters. Found by porting v2's "anabiosis, not overdraft" test.
      if (e instanceof BudgetRefused) throw e;
      const status = e instanceof NeedsHuman ? "needs_human" : "failed";
      const note = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      // Failures land in the journal too — a dashboard that only sees successes is a liar.
      const outcome: StepOutcome = { name: step.name, executor: step.executor, ms: now() - t0, outputHash: "", status };
      steps.push(outcome);
      opts.journal.append({ runId: ctx.runId, cell: manifest.name, step: step.name, ...outcome, note });
      const code = e instanceof NeedsHuman ? SPINE_CODES.NEEDS_HUMAN : codeForError(e);
      const undeclared = e instanceof CellFault && manifest.codes.length > 0 && !manifest.codes.some((c) => c.code === e.code);
      emitDtc(opts.journal, {
        code,
        cell: manifest.name,
        step: step.name,
        runId: ctx.runId,
        freeze: { executor: step.executor, inputHash, costUsd, note: undeclared ? `${note} (undeclared domain code)`.slice(0, 200) : note },
      });
      return { status, steps, evidence, costUsd, error: e instanceof Error ? e.message : String(e) };
    }

    // The label goes down with what was read. A model step that may open files or call a service read
    // something the engine did not see, so it lowers the run whether or not anybody says so.
    if (label) label = seal(after(label, step, result));

    /** The work goes to a person: said in the journal, in a trouble code and in the outcome, in the same words. */
    const handOver = (code: string, note: string, error: string): RunOutcome => {
      const spent = costUsd + (result.costUsd ?? 0);
      const outcome: StepOutcome = {
        name: step.name,
        executor: step.executor,
        ms: now() - t0,
        outputHash: hashOutput(result.output),
        status: "needs_human",
        ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      };
      steps.push(outcome);
      opts.journal.append({ runId: ctx.runId, cell: manifest.name, step: step.name, ...outcome, note });
      emitDtc(opts.journal, {
        code,
        cell: manifest.name,
        step: step.name,
        runId: ctx.runId,
        freeze: { executor: step.executor, inputHash, costUsd: spent, note },
      });
      return { status: "needs_human", steps, evidence, costUsd: spent, error };
    };

    // A step may hand the run to a person on purpose, with a reason. Same shape as a worker's
    // needsHuman, so moving a step in or out of process changes nothing about how it says this.
    if (result.needsHuman) {
      // Such a run announces nothing. A step that returns messages as well believes they were sent; two workers
      // did, and the listings they had kept were lost without a word (found 2026-12-22). So it is said out loud.
      const unsent = unsentMessages(result.output);
      const reason = unsent ? `${result.needsHuman.slice(0, 120)} — and ${unsent} message(s) this step wanted to send were NOT sent` : result.needsHuman;
      return handOver(SPINE_CODES.NEEDS_HUMAN, reason.slice(0, 200), reason);
    }

    // EVIDENCE WINS. The step may claim anything; the artifacts are the truth.
    const missing = [...(step.evidence ?? []), ...(result.evidence ?? [])].filter((p) => !existsSync(p));
    if (missing.length) {
      const list = missing.join(", ");
      return handOver(SPINE_CODES.SCHEMA_INVALID, `claimed evidence missing: ${list}`.slice(0, 200), `step "${step.name}" claimed evidence that does not exist: ${list}`);
    }

    costUsd += result.costUsd ?? 0;
    evidence.push(...(result.evidence ?? []));
    ctx.state[step.name] = result.output;

    // `record = "output"`: what a step concluded is kept on disk whether or not anything is emitted.
    // Declared once in the manifest instead of remembered by every author — the failure that taught this
    // was a triage cell whose verdicts vanished with an envelope it decided not to send (2026-08-19).
    if (step.record === "output") evidence.push(recordOutput(step, ctx, result.output, now()));
    const outcome: StepOutcome = {
      name: step.name,
      executor: step.executor,
      ms: now() - t0,
      outputHash: hashOutput(result.output),
      status: "ok",
      ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
      ...(shadowMatched !== undefined ? { shadowMatched } : {}),
      ...(replayed ? { replayed } : {}),
    };
    steps.push(outcome);
    opts.journal.append({
      ...(shadowNote ? { note: shadowNote } : {}),
      // R7 is checkable from the journal, not just from a comment: a shape_only step records what the
      // filter removed, so "no content reached the model" can be audited after the fact.
      ...(result.shapeOnly ? { shapeOnly: true, valuesDropped: result.shapeOnly.dropped, valuesKept: result.shapeOnly.kept } : {}),
      runId: ctx.runId,
      cell: manifest.name,
      step: step.name,
      ...outcome,
      ...(canaryRun ? { canary: true, inputHash } : {}),
      ...(acceptance !== undefined ? { acceptance: true, acceptanceOk: acceptance } : {}),
      ...(deoptimized ? { deoptimized: true } : {}),
    });

    // A trouble code is for a CRYSTALLIZED step that drifted (a canary caught it). A shadow step that
    // disagrees is a draft being measured: the model is still the truth, the miss is already in the journal
    // as shadowMatched=false with its note, and that stream is what the nurse reads. Raising a code on every
    // miss would turn "the draft is not ready yet" into an alarm (2026-12-17).
    if (shadowMatched === false && canaryRun) {
      emitDtc(opts.journal, {
        code: SPINE_CODES.CANARY_DIVERGENCE,
        cell: manifest.name,
        step: step.name,
        runId: ctx.runId,
        freeze: { executor: step.executor, inputHash, ...(referenceHash !== undefined ? { aiHash: referenceHash } : {}), codeHash: outcome.outputHash },
      });
      // Confirmed drift de-optimizes a crystallized step: the next run asks the model again. One
      // divergence never does this — the reference is non-deterministic and will flake.
      if (opts.quarantine) {
        const verdict = canaryVerdict(opts.journal, manifest.name, step.name, { confirmAfter: opts.confirmAfter ?? 2 });
        if (verdict.confirmedOn !== undefined) {
          opts.quarantine.add({
            cell: manifest.name,
            step: step.name,
            since: new Date(now()).toISOString(),
            reason: `canary drift confirmed: ${verdict.diverged}/${verdict.compared} comparisons diverged`,
            signature: verdict.confirmedOn,
          });
        }
      }
    }
  }

  return { status: "ok", steps, evidence, costUsd };
}
