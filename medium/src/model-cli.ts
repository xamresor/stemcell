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
//
// A failed call is priced too (2026-12-23). The CLI prints its JSON on a failure as well, with the reason and the
// price, and exits 1; this adapter used to look at the exit code first and lost both.
import { spawn } from "node:child_process";
import { notAnswered, unavailableFor, wasCut } from "./model-price.js";
import { MODEL_TOOLS, ModelFailure, timeFor, type ModelCall, type ModelPort, type ModelResult, type ModelTokens } from "./ports.js";
import { collect } from "./process.js";

export interface CliModelOptions {
  /** the binary. Default: claude */
  command?: string;
  /** model id passed through to the CLI */
  model?: string;
  /** hard wall-clock ceiling; the process is killed and the call fails */
  timeoutMs?: number;
  /** for tests: run this instead of spawning anything */
  spawnFn?: typeof spawn;
}

/** The part of the CLI's JSON this adapter reads. */
interface CliAnswer {
  result?: unknown;
  is_error?: boolean;
  total_cost_usd?: unknown;
  subtype?: unknown;
  api_error_status?: number | null;
  usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number };
  modelUsage?: Record<string, { costUSD?: number; outputTokens?: number }>;
}

function parseAnswer(stdout: string): CliAnswer | undefined {
  try {
    const v = JSON.parse(stdout) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as CliAnswer) : undefined;
  } catch {
    return undefined;
  }
}

/** The CLI counts what it read from its cache apart from the rest; everybody else counts it inside. */
function tokensOf(u: CliAnswer["usage"]): ModelTokens | undefined {
  if (!u) return undefined;
  const cached = u.cache_read_input_tokens ?? 0;
  return { input: (u.input_tokens ?? 0) + cached + (u.cache_creation_input_tokens ?? 0), cachedInput: cached, output: u.output_tokens ?? 0 };
}

/** The one that wrote the answer. The CLI lists every model it asked, and a small helper may be among them. */
function modelIn(a: CliAnswer): { model?: string } {
  const [first] = Object.entries(a.modelUsage ?? {}).sort(([, x], [, y]) => (y.costUSD ?? 0) - (x.costUSD ?? 0) || (y.outputTokens ?? 0) - (x.outputTokens ?? 0));
  return first ? { model: first[0] } : {};
}

/** The price the CLI named, or nothing at all: a missing number is not a zero. */
const priceIn = (a: CliAnswer | undefined): { costUsd?: number } => (typeof a?.total_cost_usd === "number" ? { costUsd: a.total_cost_usd } : {});

function failure(cmd: string, answer: CliAnswer | undefined, stderr: string, code: number | null): ModelFailure {
  const said = typeof answer?.result === "string" ? answer.result.trim() : "";
  const why = (said || (answer?.is_error ? String(answer.subtype ?? "unknown") : stderr.trim()) || "no stderr").slice(0, 400);
  const retryAfterMs = unavailableFor(why, answer?.api_error_status);
  // Ended by itself and printed no JSON: it never got as far as asking (a flag it does not know, a broken install).
  const nothingSent = retryAfterMs !== undefined || (!answer && !wasCut(code));
  return new ModelFailure(answer?.is_error ? `${cmd} reported an error: ${why}` : `${cmd} exited ${code}: ${why}`, {
    ...(nothingSent ? { costUsd: 0 } : {}),
    ...priceIn(answer),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

export class CliModel implements ModelPort {
  readonly name: string;
  readonly provider = "anthropic";
  constructor(private readonly o: CliModelOptions = {}) {
    this.name = `cli:${o.command ?? "claude"}${o.model ? `:${o.model}` : ""}`;
  }

  async call(c: ModelCall): Promise<ModelResult> {
    if (!(c.capUsd > 0)) throw new ModelFailure("model call refused: the budget authorised nothing (cap 0)", { costUsd: 0 });
    const cmd = this.o.command ?? "claude";
    // The question is not among them: one word of a command line may have 128 KB, and everybody on the machine can read it.
    const args = ["-p", "--output-format", "json"];
    const model = c.model || this.o.model;
    if (model) args.push("--model", model);
    // An ALLOW list that starts empty (2026-12-17). The deny list this replaces left everything unnamed
    // open: measured on a real machine, a model step read a file outside its folder and saw the mail,
    // calendar and cloud-trigger tools connected to the owner's account. Three switches close that:
    //   --tools ""              no built-in tools unless the step declared read tools;
    //   --strict-mcp-config     with no --mcp-config: no connected services at all;
    //   --setting-sources ""    the owner's own permissions, hooks and instructions are not a worker's.
    // The same switches cut the price of a trivial call about tenfold ($0.69 → $0.06 measured): the
    // owner's whole setup was being loaded into every worker's context.
    const tools = c.tools ?? [];
    const foreign = tools.filter((t) => !(MODEL_TOOLS as readonly string[]).includes(t));
    if (foreign.length) throw new ModelFailure(`model call refused: ${foreign.join(", ")} is not a tool a model step can have (only ${MODEL_TOOLS.join(", ")})`, { costUsd: 0 });
    args.push("--tools", tools.join(","), "--strict-mcp-config", "--setting-sources", "");
    // Only a step with read tools has any use for more folders; without tools the list is not passed at all.
    const dirs = tools.length ? (c.readDirs ?? []).filter((d) => d.startsWith("/")) : [];
    if (dirs.length) args.push("--add-dir", ...dirs);
    // Outside services: only from the deployment's own file, and only the tools named one by one. A whole
    // server is never allowed — a tracker's server has tools that write.
    const mcp = (c.mcpTools ?? []).filter((t) => /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(t));
    if (mcp.length && c.mcpConfig) args.push("--mcp-config", c.mcpConfig, "--allowedTools", mcp.join(","));

    const timeoutMs = timeFor(c, this.o.timeoutMs ?? 180_000);
    const spawnFn = this.o.spawnFn ?? spawn;

    const label = `model call to ${cmd}`;
    const { stdout, stderr, code } = await Promise.resolve()
      .then(() => collect(spawnFn(cmd, args, { cwd: c.cwd, stdio: ["pipe", "pipe", "pipe"], detached: true }), { timeoutMs, label, whole: true, input: c.prompt, ...(c.signal ? { signal: c.signal } : {}) }))
      .catch((e: unknown) => {
        throw notAnswered(e, label);
      });

    const answer = parseAnswer(stdout);
    if (!answer && code === 0) throw new ModelFailure(`${cmd} did not return JSON (${stdout.length} bytes) — the CLI's output format changed`);
    if (!answer || answer.is_error || code !== 0) throw failure(cmd, answer, stderr, code);
    const text = typeof answer.result === "string" ? answer.result : "";
    const price = priceIn(answer);
    if (!text.trim()) throw new ModelFailure(`${cmd} answered with no text`, price);
    const tokens = tokensOf(answer.usage);
    return { text, ...modelIn(answer), ...price, ...(tokens ? { tokens } : {}) };
  }
}
