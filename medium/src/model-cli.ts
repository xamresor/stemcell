// A model port that spawns a LOCAL agent CLI in print mode.
//
// Why this belongs in the medium: which model answers is the deployment's business (LAYERS §1), and a
// machine that already has a coding agent installed has a model without an API key, a billing account or
// a second vendor relationship. The cell above cannot tell the difference — that is what makes this a
// layer rather than a preference.
//
// MEASURED 2026-08-18 on this workstation: `claude -p … --output-format json` answers a trivial prompt in
// ~7 s and reports `total_cost_usd` — 0.034 for two words out, because the CLI pays to create its own
// prompt cache on every fresh call. Two consequences, both written into the cells that use it:
//   · the floor per call is ~$0.03, so a step that judges twenty listings does it in ONE call, not twenty;
//   · a per-run cap below the floor is not a safety feature, it is a step that can never run.
//
// What this adapter can and cannot enforce. It kills the call on a TIME ceiling, and it reports the cost
// the CLI actually charged — never the cap (recording the cap is the bug that made a $2.95 run look like
// $2.00). It cannot pre-empt spend mid-call: no local CLI takes a money ceiling. So it refuses outright
// when the cap is zero, and the budget ledger above catches an overshoot after the fact, which is the
// honest division of labour rather than a comforting one.
import { spawn } from "node:child_process";
import type { ModelCall, ModelPort, ModelResult } from "./ports.js";

export interface CliModelOptions {
  /** the binary. Default: claude */
  command?: string;
  /** model id passed through to the CLI */
  model?: string;
  /** tools the CLI may not use. Default: everything that touches the world — a text step needs none */
  disallowTools?: string[];
  /** hard wall-clock ceiling; the process is killed and the call fails */
  timeoutMs?: number;
  /** for tests: run this instead of spawning anything */
  spawnFn?: typeof spawn;
}

const DEFAULT_DISALLOWED = ["Bash", "Write", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "Task"];

export class CliModel implements ModelPort {
  readonly name: string;
  constructor(private readonly o: CliModelOptions = {}) {
    this.name = `cli:${o.command ?? "claude"}${o.model ? `:${o.model}` : ""}`;
  }

  async call(c: ModelCall): Promise<ModelResult> {
    if (!(c.capUsd > 0)) throw new Error("model call refused: the budget authorised nothing (cap 0)");
    const cmd = this.o.command ?? "claude";
    const args = ["-p", c.prompt, "--output-format", "json"];
    const model = c.model ?? this.o.model;
    if (model) args.push("--model", model);
    const disallow = this.o.disallowTools ?? DEFAULT_DISALLOWED;
    if (disallow.length) args.push("--disallowedTools", disallow.join(","));

    const timeoutMs = c.timeoutMs ?? this.o.timeoutMs ?? 180_000;
    const spawnFn = this.o.spawnFn ?? spawn;

    const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const child = spawnFn(cmd, args, { cwd: c.cwd, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`model call timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      child.stdout?.on("data", (d) => (out += String(d)));
      child.stderr?.on("data", (d) => (err += String(d)));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new Error(`${cmd} could not be started: ${e.message}`));
      });
      child.on("close", (cd) => {
        clearTimeout(timer);
        resolve({ stdout: out, stderr: err, code: cd });
      });
    });

    if (code !== 0) throw new Error(`${cmd} exited ${code}: ${stderr.trim().slice(0, 400) || "no stderr"}`);

    let parsed: { result?: unknown; is_error?: boolean; total_cost_usd?: unknown; subtype?: unknown };
    try {
      parsed = JSON.parse(stdout) as typeof parsed;
    } catch {
      throw new Error(`${cmd} did not return JSON (${stdout.length} bytes) — the CLI's output format changed`);
    }
    if (parsed.is_error) throw new Error(`${cmd} reported an error: ${String(parsed.subtype ?? "unknown")}`);
    const text = typeof parsed.result === "string" ? parsed.result : "";
    if (!text.trim()) throw new Error(`${cmd} answered with no text`);
    const cost = typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : 0;
    return { text, costUsd: cost };
  }
}
