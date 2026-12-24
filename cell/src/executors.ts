// The executors the engine needs, built from a medium and a cell root.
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
import { ModelFailure, ToolFailure, type BudgetHold, type BudgetPort, type ClockPort, type DeliveryPort, type ModelCall, type ModelPort, type ModelResult, type ToolAnswer, type ToolsPort } from "@stem-cell/medium";
import { NoAnswer, RunStopped } from "./diagnostics.js";
import { actsOnce, type StepDef } from "./manifest.js";
import type { StepContext, StepFn, StepResult } from "./steps.js";
import { withCorrections, type Corrections } from "./corrections.js";
import { redactState } from "./recon.js";
import { spendFields, usd, type Spend } from "./spend.js";
import { answerFolder, writeAnswerFiles } from "./files.js";
import type { Wait } from "./wait.js";
import { makeWorkerExecutor } from "./worker.js";

const sourceOf = (ctx: StepContext): Record<string, unknown> => ({ input: ctx.input, state: ctx.state, config: ctx.config, paths: ctx.paths });

/** What `input.a.b` leads to. Undefined: there is no such thing. */
export function valueAt(path: string, source: Record<string, unknown>): unknown {
  let value: unknown = source;
  for (const p of path.split(".")) {
    if (value === null || typeof value !== "object" || !(p in value)) return undefined;
    value = (value as Record<string, unknown>)[p];
  }
  return value;
}

const PLACE = /\{\{\s*([a-zA-Z0-9_.]+)(\?)?\s*\}\}/g;

/** The names of the values that a template asks for: `input.text`, `config.floor`. */
export const placesIn = (template: string): string[] => [...new Set([...template.matchAll(PLACE)].map((m) => m[1]!))];

/**
 * Fill `{{input.x}}`, `{{state.step}}`, `{{config.x}}`, `{{paths.x}}`. `{{input.x?}}` may be missing, and then nothing
 * stands there.
 *
 * An unknown placeholder is left as written rather than replaced with "undefined", and named in `missing`: the word
 * undefined in the middle of a sentence gets answered by the model as if it meant something.
 */
export function fill(template: string, ctx: StepContext): { text: string; missing: string[] } {
  const source = sourceOf(ctx);
  const missing = new Set<string>();
  const text = template.replace(PLACE, (whole, path: string, mayBeMissing: string | undefined) => {
    const value = valueAt(path, source);
    if (value !== undefined) return typeof value === "string" ? value : JSON.stringify(value);
    if (mayBeMissing) return "";
    missing.add(path);
    return whole;
  });
  return { text, missing: [...missing] };
}

export const interpolate = (template: string, ctx: StepContext): string => fill(template, ctx).text;

/**
 * The same for a table of values. A text that is nothing but one placeholder becomes what it leads to, so a number stays
 * a number and a list a list; `{{input.x?}}` that leads nowhere leaves its key out.
 */
export function fillAll(template: unknown, ctx: StepContext, missing: Set<string>): unknown {
  if (Array.isArray(template)) return template.map((v) => fillAll(v, ctx, missing)).filter((v) => v !== undefined);
  if (template && typeof template === "object" && !(template instanceof Date)) {
    return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, fillAll(v, ctx, missing)]).filter(([, v]) => v !== undefined));
  }
  if (typeof template !== "string") return template;
  const whole = /^\{\{\s*([a-zA-Z0-9_.]+)(\?)?\s*\}\}$/.exec(template);
  if (!whole) {
    const { text, missing: names } = fill(template, ctx);
    names.forEach((n) => missing.add(n));
    return text;
  }
  const value = valueAt(whole[1]!, sourceOf(ctx));
  if (value === undefined && !whole[2]) missing.add(whole[1]!);
  return value;
}

export const blank = (step: string, missing: string[], what: string): string =>
  `"${step}" ${what} names ${missing.join(", ")}, and this run has no such value. A name that may be missing is written with a question mark: {{${missing[0]}?}}`;

/**
 * A look at a page may not reach out. Everybody who opens it would be paid for, or would press the same button outside
 * again, and the answer would replace the last one.
 */
export class NotForAPage extends RunStopped {
  constructor(step: string, does: string) {
    super(`"${step}" ${does}, and a look at a page may not: that would happen again for everybody who opens it. Let the page show the last result, with kind = "artifact" for its route`);
    this.name = "NotForAPage";
  }
}

export interface AiExecutorOptions {
  model: ModelPort;
  budget: BudgetPort;
  /** what one run may take, from the manifest's [budget]: shared by all its model steps */
  capUsd: number;
  cellName: string;
  /** the model runs here, so a prompt may name files relative to the cell */
  cwd: string;
  modelName?: string;
  /** the organism's genome/, only for a cell that declared territory.write — else answer files stay in cellOut */
  territoryRoot?: string;
  /** the deployment's file for this cell's outside services, when it exists (out/config/mcp/<cell>.json) */
  mcpConfig?: string;
  /** whether the provider answers at all; absent = a refusal is an ordinary failure */
  wait?: Wait;
  /** the owner's standing words to this worker's model, read anew for every call */
  corrections?: () => Corrections;
}

/** Anabiosis, not overdraft: the budget refusing IS the brake, and it has its own error type so the
 *  runtime can tell "we cannot afford this" from "this went wrong". */
export class BudgetRefused extends RunStopped {
  constructor(
    owner: string,
    readonly capUsd: number,
    why?: string,
  ) {
    super(`budget refused ${usd(capUsd)} for ${owner}: ${why ?? "anabiosis, not overdraft (invariant 9)"}`);
    this.name = "BudgetRefused";
  }
}

/** What one call took, and the ledger's words when it was more than the call was allowed. */
interface Settled {
  spend: Spend;
  overCap?: string;
}

/** A model step that gave nothing to go on with, and what it took all the same. */
export class ModelStepFailed extends Error {
  constructor(
    cause: unknown,
    readonly settled: Settled,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ModelStepFailed";
  }
}

/**
 * Settle the hold with what the call says about its price. An adapter that throws anything but a `ModelFailure` says
 * nothing, and nothing said is unknown, never free.
 */
function settleHold(budget: BudgetPort, hold: BudgetHold, said: Spend): Settled {
  if (said.costUsd === undefined) {
    budget.assume(hold.holdId);
    return { spend: spendFields({ ...said, countedUsd: hold.capUsd }) };
  }
  const spend = spendFields(said);
  try {
    // what it ACTUALLY cost. Writing min(cost, cap) here is the bug that made a $2.95 run
    // look like $2.00 and flattered the cost curve by thirty percent.
    budget.capture(hold.holdId, said.costUsd);
    return { spend };
  } catch (e) {
    // Recorded first, then shouted (ledger.ts). The money is gone and the answer is here: failing the step now would
    // buy the same answer again, up to five times. So it is kept, and the broken ceiling is said out loud.
    if (said.costUsd > hold.capUsd) return { spend, overCap: (e as Error).message };
    throw e;
  }
}

/** Calls for this very message that never came back: the process that made them died, and nobody knows what they cost. */
function countLostCalls(o: AiExecutorOptions, owner: string): void {
  if (o.model.onPlan) return;
  for (const holdId of o.budget.unsettled?.(owner) ?? []) o.budget.assume(holdId);
}

function callFor(step: StepDef, ctx: StepContext, prompt: string, capUsd: number, o: AiExecutorOptions): ModelCall {
  return {
    prompt,
    capUsd,
    cwd: o.cwd,
    ...(o.modelName !== undefined ? { model: o.modelName } : {}),
    ...(step.max_minutes !== undefined ? { timeoutMs: step.max_minutes * 60_000 } : {}),
    ...(step.tools?.length ? { tools: step.tools } : {}),
    ...(step.mcp_tools?.length && o.mcpConfig ? { mcpTools: step.mcp_tools, mcpConfig: o.mcpConfig } : {}),
    // an unset template ("{{config.territory}}" with no territory) is not a folder — it is dropped
    ...(step.tools?.length && step.read_dirs?.length
      ? { readDirs: step.read_dirs.map((d) => interpolate(d, ctx).trim()).filter((d) => d.startsWith("/")) }
      : {}),
  };
}

export function makeAiExecutor(o: AiExecutorOptions): StepFn {
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    if (!step.prompt) throw new Error(`step "${step.name}" has no prompt`);
    const taken = ctx.spent + (ctx.counted ?? 0);
    const capUsd = o.capUsd - taken;
    if (o.capUsd > 0 && capUsd <= 0) {
      return { needsHuman: `"${step.name}" was not asked: the steps before it took ${usd(taken)}, and one run of this worker may take ${usd(o.capUsd)} (max_usd_per_run)` };
    }
    const corrections = o.corrections?.() ?? { lines: [] };
    if (corrections.problem) return { needsHuman: corrections.problem };
    // R7's filter, at the one boundary that matters. A cell cannot be trusted to redact itself — a step
    // that "is careful" is one refactor away from not being — so a declared shape_only step gets its state
    // described rather than shown, here, before a prompt exists.
    const shaped = step.shape_only
      ? redactState(ctx.state, { ...(step.approved_values ? { approved: step.approved_values } : {}) })
      : undefined;
    // A question with a blank in it gets an answer, and one that looks like any other (issue 1 on GitHub, 2026-12-22).
    const { text: prompt, missing } = fill(step.prompt, shaped ? { ...ctx, state: shaped.state } : ctx);
    if (missing.length) return { needsHuman: blank(step.name, missing, "was not asked: its question") };
    const closed = o.wait?.closed();
    if (closed) throw closed;
    const allowedRoots = [ctx.paths.cellOut, ...(o.territoryRoot ? [o.territoryRoot] : [])];
    const folder = step.files_to ? answerFolder(interpolate(step.files_to, ctx), allowedRoots) : undefined;

    // Owned by the message and not by the try, so that whoever takes the message over finds what its predecessor left.
    const key = ctx.messageKey ?? ctx.runId;
    const owner = `${o.cellName}:${step.name}:${key}`;
    countLostCalls(o, owner);
    const hold = o.budget.authorize(owner, capUsd, Math.max(15, (step.max_minutes ?? 0) + 1) * 60_000);
    if (!hold) throw new BudgetRefused(owner, capUsd, o.budget.whyNot?.(capUsd));

    let settled: Settled | undefined;
    try {
      const call = callFor(step, ctx, withCorrections(prompt, corrections.lines), capUsd, o);
      let res: ModelResult;
      try {
        res = await o.model.call(call);
      } catch (e) {
        const refusal = e instanceof ModelFailure ? e : undefined;
        settled = settleHold(o.budget, hold, refusal ? { ...(refusal.costUsd !== undefined ? { costUsd: refusal.costUsd } : {}), ...(refusal.onPlan ? { onPlan: true } : {}) } : {});
        const later = refusal && o.wait?.refused(refusal, key);
        if (later) throw later;
        // four more tries would end the same way and cost the same
        if (refusal?.askPerson) return { needsHuman: refusal.message, ...settled.spend };
        throw e;
      }
      settled = settleHold(o.budget, hold, res);
      o.wait?.answered();
      // The model has no hands; files it wants to leave travel in the answer and are written HERE.
      const files = folder ? writeAnswerFiles(res.text, { dir: folder, allowedRoots }) : undefined;
      return {
        output: { text: res.text, ...(files ? { files } : {}) },
        ...(res.model ? { model: res.model } : {}),
        ...(o.model.provider ? { provider: o.model.provider } : {}),
        ...(res.readOutside ? { trust: low(`model-read-outside:${o.cellName}/${step.name}`) } : {}),
        // Not claimed as evidence here: saying which files count is the checking step's job, and a file
        // listed by both would be counted twice. The paths are in the output for that step to read.
        ...settled.spend,
        ...(settled.overCap ? { overCap: settled.overCap } : {}),
        ...(corrections.lines.length ? { corrections: corrections.lines } : {}),
        // The counts travel with the result, so a run record can say what the filter actually did. "It ran"
        // is a claim; 431 values dropped is evidence.
        ...(shaped ? { shapeOnly: { dropped: shaped.dropped, kept: shaped.kept } } : {}),
      };
    } catch (e) {
      // Nothing was asked, the prompt could not even be built: the promise goes back.
      if (!settled) o.budget.release(hold.holdId);
      if (e instanceof RunStopped) throw e;
      throw new ModelStepFailed(e, settled ?? { spend: {} });
    }
  };
}

/** A service that did not say when to come back, and an owner who has to allow something first. */
const LOOK_AGAIN_MS = 15 * 60_000;

export interface ToolExecutorOptions {
  tools: ToolsPort;
  cellName: string;
  /** the door to a service, or to one tool of it for this worker: closed for a while after it was found closed */
  door: (name: string) => Wait;
}

/**
 * One call to an outside service. What can go wrong has five ends:
 *
 *   forbidden the owner has not allowed this worker the tool. The work waits, and the note holds the command that allows it.
 *   closed    nothing has left this machine: the service is down, or does not let us in. The work waits.
 *   refused   the service has read the call and done nothing. The same call again would get the same answer: a person.
 *   unknown   it was sent, and nobody knows. A step that acts outside goes to a person, a step that looks is tried again.
 *   isError   the tool itself says that it went wrong, in words made for people. The same two ways as unknown.
 */
export function makeToolExecutor(o: ToolExecutorOptions): StepFn {
  const call = async (ctx: StepContext, c: { server: string; tool: string; args: Record<string, unknown>; named: boolean }): Promise<ToolAnswer> => {
    const later = (door: Wait, e: ToolFailure): Error => door.refused({ message: e.message, retryAfterMs: e.retryAfterMs ?? LOOK_AGAIN_MS }, ctx.messageKey ?? ctx.runId) ?? e;
    const service = o.door(c.server);
    const permission = o.door(`${c.server}/${c.tool} for ${o.cellName}`);
    const closed = service.closed();
    if (closed) throw closed;
    let failure: ToolFailure | undefined;
    const said = await o.tools.call({ cell: o.cellName, ...c }).catch((e: unknown) => {
      if (!(e instanceof ToolFailure)) throw e;
      failure = e;
    });
    if (failure?.kind === "forbidden") throw later(permission, failure);
    permission.answered();
    if (failure?.kind === "closed") throw later(service, failure);
    service.answered();
    if (failure) throw failure.kind === "unknown" ? new NoAnswer(`"${c.server}"`, failure.message, failure) : failure;
    return said!;
  };
  return async (step, ctx) => {
    const missing = new Set<string>();
    const [server, tool, args] = [step.server, step.tool, step.args ?? {}].map((t) => fillAll(t, ctx, missing));
    if (missing.size) return { needsHuman: blank(step.name, [...missing], "was not done: it") };
    if (typeof args !== "object" || args === null || Array.isArray(args)) return { needsHuman: `"${step.name}" was not done: ${String(step.args)} leads to no table of values` };
    const [to, what] = [String(server), String(tool)];
    let said: ToolAnswer;
    try {
      said = await call(ctx, { server: to, tool: what, args: args as Record<string, unknown>, named: to === step.server && what === step.tool });
    } catch (e) {
      if (e instanceof ToolFailure) return { needsHuman: `"${step.name}" was not done: ${e.message}` };
      throw e;
    }
    if (said.isError) {
      const words = `"${to}" says that ${what} did not work: ${said.text.slice(0, 500) || "without a reason"}`;
      if (!actsOnce(step, ctx.type)) throw new Error(words);
      return { needsHuman: `${words}. "${step.name}" acts outside, so look whether a part of it happened. It will not start again by itself` };
    }
    return {
      output: { text: said.text, ...(said.data !== undefined ? { data: said.data } : {}) },
      trust: low(`tool:${to}/${what}`),
      ...(actsOnce(step, ctx.type) ? { did: { what: `${to}/${what}`, to, content: args } } : {}),
    };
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
export function makeMaintainExecutor(o: { delivery: DeliveryPort; clock: ClockPort; aboutCode?: StepFn }): StepFn {
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    if (step.action?.startsWith("code.") && o.aboutCode) return o.aboutCode(step, ctx);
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
export const refusing = (why: string): ModelPort => ({
  name: "none",
  call: async () => {
    // It costs nothing and it is nobody's failed attempt: a timer without the variable used to bury, in five tries,
    // the work that the console next to it could have done.
    throw new ModelFailure(why, { costUsd: 0, retryAfterMs: 15 * 60_000 });
  },
});
export const refusingModel = refusing("no model is chosen on this machine — `stem-cell models find` lists what it has, and `stem-cell models use <name>` switches spending on");
