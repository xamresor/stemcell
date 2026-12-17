// A model port that spawns the LOCAL OpenAI Codex CLI in non-interactive mode.
//
// Same layer, same reason as model-cli.ts: which model answers is the deployment's business, and a machine
// whose owner has signed Codex in with a ChatGPT subscription has a model without an API key. The cell
// above cannot tell this adapter from the Claude one — that is the whole point of it being a port.
//
// MEASURED 2026-09-08 on the workstation (codex-cli 0.136.0): `codex exec --json` writes one JSON event per
// line — thread.started · turn.started · item.completed{item:{type:"agent_message",text}} · turn.completed
// {usage:{input_tokens,cached_input_tokens,output_tokens}} — and `-o <file>` writes the final message to a
// file. Errors arrive as {"type":"error",message} followed by {"type":"turn.failed"} with exit code 0 on
// some versions, so the exit code alone is NOT the verdict; the events are.
//
// Two things this adapter cannot do, written down rather than papered over:
//   · it cannot report a price. A subscription bills nothing per call, and the CLI reports tokens, not
//     dollars. costUsd is therefore 0 and the budget ledger above will never trip on this port — the
//     ceiling that protects a subscription is the CLI's own rate window, not our ledger. Tokens are kept
//     in `tokens` for the journal so a run can still be compared to a metered one.
//   · it cannot share a login between two machines. Refresh tokens are single-use: the first machine to
//     refresh invalidates the other's copy ("refresh token was already used", seen 2026-09-08). One login
//     per machine, done by the owner with `codex login`; never copy auth.json around.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelCall, ModelPort, ModelResult } from "./ports.js";

export interface CodexModelOptions {
  /** the binary. Default: codex */
  command?: string;
  /** model id passed through as -m */
  model?: string;
  /** hard wall-clock ceiling; the process is killed and the call fails */
  timeoutMs?: number;
  /** for tests: run this instead of spawning anything */
  spawnFn?: typeof spawn;
}

export interface CodexTokens {
  input: number;
  cachedInput: number;
  output: number;
}

export interface CodexModelResult extends ModelResult {
  tokens?: CodexTokens;
}

interface CodexEvent {
  type?: string;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; text?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
}

export class CodexCliModel implements ModelPort {
  readonly name: string;
  constructor(private readonly o: CodexModelOptions = {}) {
    this.name = `cli:${o.command ?? "codex"}${o.model ? `:${o.model}` : ""}`;
  }

  async call(c: ModelCall): Promise<CodexModelResult> {
    if (!(c.capUsd > 0)) throw new Error("model call refused: the budget authorised nothing (cap 0)");
    const cmd = this.o.command ?? "codex";
    const scratch = mkdtempSync(join(tmpdir(), "stem-cell-codex-"));
    const lastFile = join(scratch, "last.txt");
    // read-only sandbox, no repo check, nothing persisted to the owner's session history: a text step
    // needs a model, not a coding agent with hands.
    const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-o", lastFile];
    const model = c.model ?? this.o.model;
    if (model) args.push("-m", model);
    args.push(c.prompt);

    const timeoutMs = c.timeoutMs ?? this.o.timeoutMs ?? 180_000;
    const spawnFn = this.o.spawnFn ?? spawn;

    try {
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

      const events = parseEvents(stdout);
      if (events.length === 0) {
        throw new Error(`${cmd} exited ${code} and wrote no JSON events: ${stderr.trim().slice(0, 400) || "no stderr"}`);
      }
      const failed = events.find((e) => e.type === "error" || e.type === "turn.failed");
      if (failed) {
        const msg = failed.message ?? failed.error?.message ?? "unknown";
        throw new Error(`${cmd} reported an error: ${msg.slice(0, 400)}`);
      }
      if (code !== 0) throw new Error(`${cmd} exited ${code}: ${stderr.trim().slice(0, 400) || "no stderr"}`);

      let text = "";
      try {
        text = readFileSync(lastFile, "utf8");
      } catch {
        // fall back to the last agent_message event
        const msgs = events.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message");
        text = msgs.length ? String(msgs[msgs.length - 1]!.item?.text ?? "") : "";
      }
      if (!text.trim()) throw new Error(`${cmd} answered with no text`);

      const done = events.find((e) => e.type === "turn.completed");
      const u = done?.usage;
      const tokens: CodexTokens | undefined = u
        ? { input: u.input_tokens ?? 0, cachedInput: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0 }
        : undefined;
      return { text, costUsd: 0, ...(tokens ? { tokens } : {}) };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

export function parseEvents(stdout: string): CodexEvent[] {
  const out: CodexEvent[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      out.push(JSON.parse(t) as CodexEvent);
    } catch {
      // a partial or non-JSON line is noise, not an event
    }
  }
  return out;
}
