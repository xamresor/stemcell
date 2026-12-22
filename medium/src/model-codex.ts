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
//
// THE JAIL (2026-12-17). `-s read-only` stops Codex from WRITING; it still lets the model run `cat` on any
// file the owner can read. Measured: a step asked for a file outside its folder and got it. Codex has no
// switch for "no tools at all", so the limit is put around the whole CLI instead: bubblewrap with a root
// that holds only the system's programs, Codex's own folder (its login), a scratch folder for the answer,
// and the step's folder read-only. Home, /etc, the instance's secrets and every other cell are simply not
// there. Measured the same day: inside the jail the same request answers CANNOT, and an ordinary question
// is still answered. On by default and fail-closed: no bubblewrap, no call — unless the deployment says
// STEM_CELL_CODEX_JAIL=off out loud.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelCall, ModelPort, ModelResult } from "./ports.js";

export interface CodexJail {
  /** the real path of the codex binary */
  exe: string;
  home: string;
  /** where the answer file is written */
  scratch: string;
  /** the step's folder — visible read-only */
  cwd: string;
  /** more folders the step declared it reads */
  readDirs: string[];
}

/** The bubblewrap arguments for one Codex call: a root with nothing in it but what the call needs. */
export function codexJailArgs(j: CodexJail): string[] {
  const codexHome = join(j.home, ".codex");
  const a = [
    "--unshare-all", "--share-net", "--die-with-parent",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl", "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
    "--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf", "--ro-bind-try", "/etc/hosts", "/etc/hosts", "--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--bind", codexHome, codexHome,
    "--bind", j.scratch, j.scratch,
    "--ro-bind", j.cwd, j.cwd,
  ];
  for (const d of j.readDirs) a.push("--ro-bind", d, d);
  // a binary installed outside ~/.codex and /usr (npm global, /opt) has to be visible to be run
  if (!j.exe.startsWith(`${codexHome}/`) && !j.exe.startsWith("/usr/")) a.push("--ro-bind", dirname(j.exe), dirname(j.exe));
  a.push("--chdir", j.cwd, "--setenv", "HOME", j.home);
  return a;
}

export interface CodexModelOptions {
  /** the binary. Default: codex */
  command?: string;
  /** model id passed through as -m */
  model?: string;
  /** hard wall-clock ceiling; the process is killed and the call fails */
  timeoutMs?: number;
  /** for tests: run this instead of spawning anything */
  spawnFn?: typeof spawn;
  /** "bwrap" (default) runs the CLI in the jail; "off" only when the deployment said so */
  jail?: "bwrap" | "off";
  /** for tests: the binary's real path, and whether bubblewrap is there */
  resolveExe?: (cmd: string) => string | undefined;
  hasBwrap?: () => boolean;
}

const whichReal = (cmd: string): string | undefined => {
  try {
    if (cmd.includes("/")) return realpathSync(cmd);
    const r = spawnSync("sh", ["-c", `command -v -- "$0"`, cmd], { encoding: "utf8" });
    const p = r.stdout.trim();
    return p ? realpathSync(p) : undefined;
  } catch {
    return undefined;
  }
};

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

    let run = cmd;
    let runArgs = args;
    const jail = this.o.jail ?? (process.env.STEM_CELL_CODEX_JAIL === "off" ? "off" : "bwrap");
    if (jail === "bwrap") {
      const hasBwrap = this.o.hasBwrap ?? (() => spawnSync("bwrap", ["--version"]).status === 0);
      const exe = (this.o.resolveExe ?? whichReal)(cmd);
      if (!hasBwrap() || !exe) {
        rmSync(scratch, { recursive: true, force: true });
        throw new Error(
          !exe
            ? `model call refused: ${cmd} was not found, so it cannot be put in the jail`
            : "model call refused: Codex runs in a bubblewrap jail and bubblewrap is not installed (apt install bubblewrap). STEM_CELL_CODEX_JAIL=off runs it without one — then the model can read every file this user can",
        );
      }
      run = "bwrap";
      runArgs = [...codexJailArgs({ exe, home: homedir(), scratch, cwd: c.cwd ?? scratch, readDirs: (c.tools?.length ? c.readDirs ?? [] : []).filter((d) => d.startsWith("/")) }), "--", exe, ...args];
    }

    const timeoutMs = c.timeoutMs ?? this.o.timeoutMs ?? 180_000;
    const spawnFn = this.o.spawnFn ?? spawn;

    try {
      const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
        const child = spawnFn(run, runArgs, { ...(jail === "off" && c.cwd ? { cwd: c.cwd } : {}), stdio: ["ignore", "pipe", "pipe"] });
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
      // Codex has no switch for "no tools", so it may have opened any file its jail shows
      return { text, costUsd: 0, readOutside: true, ...(tokens ? { tokens } : {}) };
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
