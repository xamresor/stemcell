// A step that runs OUTSIDE this process, in any language.
//
// Layer 2 is stable and must run with almost no dependencies; the genome is what changes constantly
// and is written in whatever suits the job. The Google client libraries are Python; rewriting OAuth
// in TypeScript to keep the language uniform would be the wrong kind of tidiness.
//
// The contract is the smallest thing that can work:
//
//   layer 2 → worker   one JSON line on stdin:  {protocol, runId, messageKey, cell, workflow, step, input, state, config, paths}
//   worker → layer 2   one JSON line on stdout: {ok, output?, evidence?, costUsd?, needsHuman?, error?, askModel?}
//
// Everything else follows:
//   · A worker gets DATA, not ports. It cannot touch the wire, the registry or the journal — a
//     worker is not a cell, and composition is envelopes. A step that needs the wire stays in
//     process, and the split usefully tells you which steps are pure transforms.
//   · Evidence stays layer 2's business. A worker may CLAIM files; the engine checks they exist.
//     Nothing about moving a step out of process weakens invariant 4.
//   · stdout is the channel, so anything a worker prints for a human goes to stderr. A worker that
//     chats on stdout breaks its own protocol, and we say so plainly instead of guessing.
import { spawn } from "node:child_process";
import { ProcessFailure, collect } from "@stem-cell/medium";
import type { StepDef } from "./manifest.js";
import { NeedsHuman, type StepContext, type StepFn, type StepResult } from "./steps.js";

/** Bumped only on an incompatible change; a worker may refuse a protocol it does not know. */
export const WORKER_PROTOCOL = 1;

export interface WorkerRequest {
  protocol: number;
  runId: string;
  /** which message this is: the same on every try, so a service that takes an idempotency key can be given one */
  messageKey?: string;
  cell: string;
  workflow: string;
  /** the type of the envelope that started this run — an out-of-process step learns no less */
  type: string;
  step: string;
  input: Record<string, unknown>;
  /** outputs of the steps that already ran in this run */
  state: Record<string, unknown>;
  config: Record<string, unknown>;
  /** the label of this run so far (trust.ts) */
  trust?: StepContext["trust"];
  paths: StepContext["paths"];
}

export interface WorkerResponse {
  ok: boolean;
  output?: unknown;
  /** file paths the step claims to have produced — layer 2 checks they exist */
  evidence?: string[];
  costUsd?: number;
  /** the label of what the step read; it can only lower the run's */
  trust?: StepResult["trust"];
  /** true = a human must look; false or absent with ok:false = a plain failure */
  needsHuman?: boolean;
  error?: string;
  /** with ok:true and instead of an output: not sure about this one, and why — the engine asks the model */
  askModel?: string;
}

export interface WorkerOptions {
  /** the command line as written in the manifest: "python3 steps/collect.py" */
  command: string;
  /** working directory — the cell root, so a worker may use paths relative to itself */
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

/** The worker ended, or was ended, without saying how it went. What it did outside by then, nobody knows. */
export class WorkerSilent extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "WorkerSilent";
  }
}

export function parseWorkerResponse(raw: string): WorkerResponse {
  // The LAST JSON line wins. A worker that logs a stray line before its answer is sloppy, not
  // broken, and refusing it would send people editing prints instead of shipping.
  const line = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) throw new Error("worker wrote nothing to stdout (a worker answers with exactly one JSON line)");
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`worker's last stdout line is not JSON: ${line.slice(0, 200)}`);
  }
  if (!parsed || typeof parsed !== "object" || typeof (parsed as WorkerResponse).ok !== "boolean") {
    throw new Error(`worker response must be an object with "ok": ${line.slice(0, 200)}`);
  }
  return parsed as WorkerResponse;
}

export async function runWorker(req: WorkerRequest, o: WorkerOptions): Promise<StepResult> {
  const [bin, ...args] = o.command.split(/\s+/).filter(Boolean);
  if (!bin) throw new Error("worker command is empty");
  const child = spawn(bin, args, { cwd: o.cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...o.env } });
  const { stdout, stderr, code } = await collect(child, {
    timeoutMs: o.timeoutMs ?? 5 * 60_000,
    label: `worker "${o.command}"`,
    input: `${JSON.stringify(req)}\n`,
  }).catch((e: unknown) => {
    throw e instanceof ProcessFailure && e.started ? new WorkerSilent(e.message, e) : e;
  });

  let res: WorkerResponse;
  try {
    res = parseWorkerResponse(stdout);
  } catch (e) {
    const detail = stderr.trim() ? ` — stderr: ${stderr.trim().slice(0, 300)}` : "";
    throw new WorkerSilent(`${(e as Error).message}${detail} (exit ${code})`, e);
  }
  if (!res.ok) {
    const message = res.error ?? "worker reported failure without a reason";
    // needsHuman is a first-class outcome, not a kind of error: a credential cannot be produced
    // by retrying, so saying "failed" would send the runtime into a pointless loop.
    throw res.needsHuman ? new NeedsHuman(message) : new Error(message);
  }
  return {
    ...(typeof res.askModel === "string" ? { askModel: res.askModel } : { output: res.output }),
    ...(res.evidence !== undefined ? { evidence: res.evidence } : {}),
    ...(res.trust !== undefined ? { trust: res.trust } : {}),
    ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
  };
}

export function makeWorkerExecutor(cwd: string, timeoutMs?: number): StepFn {
  return async (step: StepDef, ctx: StepContext): Promise<StepResult> => {
    if (!step.worker) throw new Error(`step "${step.name}" has no worker command`);
    return runWorker(
      {
        protocol: WORKER_PROTOCOL,
        runId: ctx.runId,
        ...(ctx.messageKey !== undefined ? { messageKey: ctx.messageKey } : {}),
        cell: ctx.cell,
        workflow: ctx.workflow,
        type: ctx.type,
        step: step.name,
        input: ctx.input,
        state: ctx.state,
        config: ctx.config,
        ...(ctx.trust ? { trust: ctx.trust } : {}),
        paths: ctx.paths,
      },
      { command: step.worker, cwd, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
    );
  };
}
