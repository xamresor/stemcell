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
//   · it cannot report a price. The CLI reports tokens, not dollars. Who pays decides what that means
//     (2026-12-23; before that it was $0 for everybody):
//       a ChatGPT subscription — no dollars per call. costUsd is 0, marked `onPlan`, and the budget ledger above
//         never trips. The ceiling is the plan's own limit; when it is reached the work waits (`retryAfterMs`);
//       an API key — dollars, and this adapter does not know how many. The price stays unknown and the whole cap
//         is counted, unless the deployment gives a price list (STEM_CELL_MODEL_PRICE).
//     Only a positive "API key" from `codex login status` (or CODEX_API_KEY, or a price list) means the second:
//     when the CLI says nothing clear, a subscription is assumed, as before, so no install stops by itself.
//     Tokens go to the journal in both cases, so a run can still be compared to a metered one.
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
import { CLOSED_MS, notAnswered, priceOf, unavailableFor, wasCut, type ModelPrice } from "./model-price.js";
import { ModelFailure, notClaude, timeFor, type ModelCall, type ModelPort, type ModelResult } from "./ports.js";
import { collect } from "./process.js";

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
  /** what the tokens cost, when an API key pays for them */
  price?: ModelPrice;
  /** for tests: what `codex login status` prints */
  loginStatus?: () => string;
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

/** Never shown and never logged: for an API key the line ends with a piece of it. */
const askLoginStatus = (cmd: string): string => {
  const r = spawnSync(cmd, ["login", "status"], { encoding: "utf8", timeout: 5000 });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
};

/** Asking takes 40 ms; a process that lives for weeks must still notice that the owner signed in another way. */
const LOGIN_KNOWN_MS = 10 * 60_000;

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
  readonly provider = "openai";
  private login?: { onPlan: boolean; at: number };
  constructor(private readonly o: CodexModelOptions = {}) {
    this.name = `cli:${o.command ?? "codex"}${o.model ? `:${o.model}` : ""}`;
  }

  get onPlan(): boolean {
    if (this.o.price || process.env.CODEX_API_KEY) return false;
    if (!this.login || Date.now() - this.login.at > LOGIN_KNOWN_MS) {
      // a test that replaced the program must not ask the real one on whatever machine it runs
      const ask = this.o.loginStatus ?? (this.o.spawnFn ? () => "" : () => askLoginStatus(this.o.command ?? "codex"));
      this.login = { onPlan: !/api key/i.test(ask()), at: Date.now() };
    }
    return this.login.onPlan;
  }

  async call(c: ModelCall): Promise<CodexModelResult> {
    if (!(c.capUsd > 0)) throw new ModelFailure("model call refused: the budget authorised nothing (cap 0)", { costUsd: 0 });
    const cmd = this.o.command ?? "codex";
    const scratch = mkdtempSync(join(tmpdir(), "stem-cell-codex-"));
    const lastFile = join(scratch, "last.txt");
    // read-only sandbox, no repo check, nothing persisted to the owner's session history: a text step
    // needs a model, not a coding agent with hands.
    const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-o", lastFile];
    const model = notClaude(c.model) ?? this.o.model;
    if (model) args.push("-m", model);
    args.push("-"); // the question comes in on stdin (model-cli.ts says why)

    let run = cmd;
    let runArgs = args;
    const jail = this.o.jail ?? (process.env.STEM_CELL_CODEX_JAIL === "off" ? "off" : "bwrap");
    if (jail === "bwrap") {
      const hasBwrap = this.o.hasBwrap ?? (() => spawnSync("bwrap", ["--version"]).status === 0);
      const exe = (this.o.resolveExe ?? whichReal)(cmd);
      if (!hasBwrap() || !exe) {
        rmSync(scratch, { recursive: true, force: true });
        throw new ModelFailure(
          !exe
            ? `model call refused: ${cmd} was not found, so it cannot be put in the jail`
            : "model call refused: Codex runs in a bubblewrap jail and bubblewrap is not installed (apt install bubblewrap). STEM_CELL_CODEX_JAIL=off runs it without one — then the model can read every file this user can",
          { costUsd: 0, retryAfterMs: CLOSED_MS },
        );
      }
      run = "bwrap";
      runArgs = [...codexJailArgs({ exe, home: homedir(), scratch, cwd: c.cwd ?? scratch, readDirs: (c.tools?.length ? c.readDirs ?? [] : []).filter((d) => d.startsWith("/")) }), "--", exe, ...args];
    }

    const timeoutMs = timeFor(c, this.o.timeoutMs ?? 180_000);
    const spawnFn = this.o.spawnFn ?? spawn;

    const onPlan = this.onPlan;
    const label = `model call to ${cmd}`;
    const failed = (message: string, o: { nothingSent?: boolean; retryAfterMs?: number }): ModelFailure =>
      new ModelFailure(message, {
        ...(onPlan ? { costUsd: 0, onPlan } : o.nothingSent ? { costUsd: 0 } : {}),
        ...(o.retryAfterMs !== undefined ? { retryAfterMs: o.retryAfterMs } : {}),
      });
    /** An error in the CLI's own words. A refusal that is about everybody was answered before any work, so it is free. */
    const refused = (message: string, why: string, nothingSent = false): ModelFailure => {
      const retryAfterMs = unavailableFor(why);
      return failed(message, { nothingSent: nothingSent || retryAfterMs !== undefined, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
    };

    try {
      const { stdout, stderr, code } = await Promise.resolve()
        .then(() => collect(spawnFn(run, runArgs, { ...(jail === "off" && c.cwd ? { cwd: c.cwd } : {}), stdio: ["pipe", "pipe", "pipe"], detached: true }), { timeoutMs, label, whole: true, input: c.prompt, ...(c.signal ? { signal: c.signal } : {}) }))
        .catch((e: unknown) => {
          const f = notAnswered(e, label);
          throw failed(f.message, { nothingSent: f.costUsd === 0, ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}) });
        });

      const events = parseEvents(stdout);
      const said = stderr.trim().slice(0, 400);
      if (events.length === 0) throw refused(`${cmd} exited ${code} and wrote no JSON events: ${said || "no stderr"}`, said, !wasCut(code));
      const error = events.find((e) => e.type === "error" || e.type === "turn.failed");
      if (error) {
        const why = (error.message ?? error.error?.message ?? "unknown").slice(0, 400);
        throw refused(`${cmd} reported an error: ${why}`, why);
      }
      if (code !== 0) throw refused(`${cmd} exited ${code}: ${said || "no stderr"}`, said);

      const u = events.find((e) => e.type === "turn.completed")?.usage;
      const tokens: CodexTokens | undefined = u
        ? { input: u.input_tokens ?? 0, cachedInput: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0 }
        : undefined;
      const price = onPlan ? { costUsd: 0, onPlan } : this.o.price && tokens ? { costUsd: priceOf(tokens, this.o.price) } : {};

      let text = "";
      try {
        text = readFileSync(lastFile, "utf8");
      } catch {
        // fall back to the last agent_message event
        const msgs = events.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message");
        text = msgs.length ? String(msgs[msgs.length - 1]!.item?.text ?? "") : "";
      }
      if (!text.trim()) throw new ModelFailure(`${cmd} answered with no text`, price);

      // Codex has no switch for "no tools", so it may have opened any file its jail shows
      return { text, readOutside: true, ...(model ? { model } : {}), ...price, ...(tokens ? { tokens } : {}) };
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
