// The two executors the engine needs, built from a medium and a cell root.
//
// The `ai` one is a thin wrapper: interpolate the prompt, authorize a cap, call whatever model the
// medium provides, capture what it actually cost. It does NOT choose a model — that is the medium's
// business, which is why `backend` disappeared from the manifest. A mock run swaps the medium's model
// port, and nothing inside a cell knows the difference.
//
// The `code` one resolves a step to either a module in this process or a worker in another, and
// refuses to guess when a step declares neither.
import { low } from "./trust.js";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BudgetPort, ClockPort, DeliveryPort, ModelPort } from "@stem-cell/medium";
import type { StepDef } from "./manifest.js";
import type { StepContext, StepFn, StepResult } from "./steps.js";
import { redactState } from "./recon.js";
import { writeAnswerFiles } from "./files.js";
import { makeWorkerExecutor } from "./worker.js";

/**
 * Fill `{{input.x}}`, `{{state.step}}`, `{{config.x}}`, `{{paths.x}}` in a prompt.
 *
 * An unknown placeholder is left as written rather than replaced with "undefined": a prompt that
 * still visibly says {{input.date}} tells you what went wrong, while the word undefined in the
 * middle of a sentence gets answered by the model as if it meant something.
 */
export function interpolate(template: string, ctx: StepContext): string {
  const source: Record<string, unknown> = { input: ctx.input, state: ctx.state, config: ctx.config, paths: ctx.paths };
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (whole, path: string) => {
    const parts = path.split(".");
    let value: unknown = source;
    for (const p of parts) {
      if (value === null || typeof value !== "object" || !(p in (value as Record<string, unknown>))) return whole;
      value = (value as Record<string, unknown>)[p];
    }
    if (value === undefined) return whole;
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

export interface AiExecutorOptions {
  model: ModelPort;
  budget: BudgetPort;
  /** per-run ceiling from the manifest's [budget]; the hard stop for one call */
  capUsd: number;
  cellName: string;
  /** the model runs here, so a prompt may name files relative to the cell */
  cwd: string;
  modelName?: string;
  /** the organism's genome/, only for a cell that declared territory.write — else answer files stay in cellOut */
  territoryRoot?: string;
  /** the deployment's file for this cell's outside services, when it exists (out/config/mcp/<cell>.json) */
  mcpConfig?: string;
}

/** Anabiosis, not overdraft: the budget refusing IS the brake, and it has its own error type so the
 *  runtime can tell "we cannot afford this" from "this went wrong". */
export class BudgetRefused extends Error {
  constructor(owner: string, capUsd: number) {
    super(`budget refused ${capUsd} for ${owner} — anabiosis, not overdraft (invariant 9)`);
    this.name = "BudgetRefused";
  }
}

export function makeAiExecutor(o: AiExecutorOptions): StepFn {
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    if (!step.prompt) throw new Error(`step "${step.name}" has no prompt`);
    const owner = `${o.cellName}:${step.name}:${ctx.runId}`;
    const hold = o.budget.authorize(owner, o.capUsd);
    if (!hold) throw new BudgetRefused(owner, o.capUsd);
    // R7's filter, at the one boundary that matters. A cell cannot be trusted to redact itself — a step
    // that "is careful" is one refactor away from not being — so a declared shape_only step gets its state
    // described rather than shown, here, before a prompt exists.
    const shaped = step.shape_only
      ? redactState(ctx.state, { ...(step.approved_values ? { approved: step.approved_values } : {}) })
      : undefined;
    const promptCtx = shaped ? { ...ctx, state: shaped.state } : ctx;

    try {
      const res = await o.model.call({
        prompt: interpolate(step.prompt, promptCtx),
        capUsd: o.capUsd,
        cwd: o.cwd,
        ...(o.modelName !== undefined ? { model: o.modelName } : {}),
        ...(step.tools?.length ? { tools: step.tools } : {}),
        ...(step.mcp_tools?.length && o.mcpConfig ? { mcpTools: step.mcp_tools, mcpConfig: o.mcpConfig } : {}),
        // an unset template ("{{config.territory}}" with no territory) is not a folder — it is dropped
        ...(step.tools?.length && step.read_dirs?.length
          ? { readDirs: step.read_dirs.map((d) => interpolate(d, ctx).trim()).filter((d) => d.startsWith("/")) }
          : {}),
      });
      // capture what it ACTUALLY cost. Writing min(cost, cap) here is the bug that made a $2.95 run
      // look like $2.00 and flattered the cost curve by thirty percent.
      o.budget.capture(hold.holdId, res.costUsd);
      // The model has no hands; files it wants to leave travel in the answer and are written HERE, after
      // the path check. An unfilled template is refused: "{{input.id}}" is not a folder name.
      let files: string[] | undefined;
      if (step.files_to) {
        const dir = interpolate(step.files_to, ctx);
        if (dir.includes("{{")) throw new Error(`step "${step.name}": files_to has a value this run does not carry: ${dir}`);
        files = writeAnswerFiles(res.text, { dir, allowedRoots: [ctx.paths.cellOut, ...(o.territoryRoot ? [o.territoryRoot] : [])] });
      }
      return {
        output: { text: res.text, ...(files ? { files } : {}) },
        ...(res.readOutside ? { trust: low(`model-read-outside:${o.cellName}/${step.name}`) } : {}),
        // Not claimed as evidence here: saying which files count is the checking step's job, and a file
        // listed by both would be counted twice. The paths are in the output for that step to read.
        costUsd: res.costUsd,
        // The counts travel with the result, so a run record can say what the filter actually did. "It ran"
        // is a claim; 431 values dropped is evidence.
        ...(shaped ? { shapeOnly: { dropped: shaped.dropped, kept: shaped.kept } } : {}),
      };
    } catch (e) {
      // the call never happened, or it blew up before spending — return the promise to the pool
      if (!(e instanceof Error) || !/exceeded cap/.test(e.message)) o.budget.release(hold.holdId);
      throw e;
    }
  };
}

/**
 * The medium's own housekeeping, scheduled by a cell that contains no code at all.
 *
 * The policy is the manifest's (`retention_days`, overridable by the target's `config.retentionDays`);
 * the operation is the port's. A cell never sees the port, so it cannot reach past prune into the wire,
 * and it cannot open the spool's tables — which is exactly the mistake v2's janitor was forged with.
 *
 * There is no evidence file to check: a deletion leaves nothing behind. The journal line and the run
 * record are the trace, and the counts are the output the next cell receives.
 */
export function makeMaintainExecutor(o: { delivery: DeliveryPort; clock: ClockPort }): StepFn {
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    if (step.action !== "delivery.prune") throw new Error(`step "${step.name}": unknown maintenance action ${JSON.stringify(step.action)}`);
    const declared = step.retention_days ?? 0;
    const configured = ctx.config.retentionDays;
    const days = typeof configured === "number" && configured > 0 ? configured : declared;
    if (!(days > 0)) throw new Error(`step "${step.name}": retention_days is not set — refusing to guess how much history to forget`);
    const cutoffMs = o.clock.now() - days * 24 * 60 * 60 * 1000;
    // prune() must never touch pending, processing or dead rows — that is the port's contract, and the
    // delivery suite tests it. Only fully settled work is safe to forget.
    const { messages, outputs } = o.delivery.prune(cutoffMs);
    return { output: { action: step.action, retentionDays: days, cutoffMs, messagesPruned: messages, outputsPruned: outputs } };
  };
}

/** A module step: `export default (ctx) => StepResult`, resolved relative to the cell root. */
export type ModuleLoader = (absPath: string) => Promise<StepFn | ((ctx: StepContext) => Promise<StepResult> | StepResult)>;

const defaultLoader: ModuleLoader = async (absPath) => {
  const mod = (await import(pathToFileURL(absPath).href)) as { default?: unknown };
  if (typeof mod.default !== "function") throw new Error(`${absPath}: a code step must default-export a function`);
  return mod.default as StepFn;
};

export function makeCodeExecutor(cellRoot: string, loader: ModuleLoader = defaultLoader, timeoutMs?: number): StepFn {
  const worker = makeWorkerExecutor(cellRoot, timeoutMs);
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    if (step.worker) return worker(step, ctx);
    if (!step.module) throw new Error(`step "${step.name}": a code step needs a module or a worker`);
    const fn = await loader(join(cellRoot, step.module));
    // both shapes are accepted: (step, ctx) for a generic module, (ctx) for the common case
    const result = fn.length >= 2 ? await (fn as StepFn)(step, ctx) : await (fn as (c: StepContext) => Promise<StepResult>)(ctx);
    return result;
  };
}

/**
 * A model that costs nothing and invents nothing: it returns the prompt's own instruction back.
 * Used by tests and by `--dry`, and it exists so that "can this cell run at all" never depends on
 * having money in the pool.
 */
export const echoModel: ModelPort = {
  name: "echo",
  call: async ({ prompt }) => ({ text: `echo: ${prompt.slice(0, 200)}`, costUsd: 0 }),
};

/**
 * A model port that exists and refuses to be used.
 *
 * The operating CLI deliberately wires no model — a command that can quietly spend money is a command
 * someone runs twice. But `needs = ["model"]` is checked for PRESENCE at boot, so leaving the port out
 * meant a cell with one AI step could never pass health at all: the answer to "would you work here"
 * was always "there is no model", on a machine where the real run has one. The question and the
 * spending are different things. So the port is there, and calling it says so.
 *
 * Found by the mutation suite: enabling a cartridge to test the health gate made the gate refuse the
 * cartridge for a reason that had nothing to do with the cartridge.
 */
export const refusingModel: ModelPort = {
  name: "none",
  call: async () => {
    throw new Error("this command wires no model on purpose — run the cell through `pump` or `run`, where spending is intended");
  },
};
