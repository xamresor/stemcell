// What every command stands on: which checkout, which instance, which workers, which stores.
//
// Read once, when the process starts. A command is a function of the medium and its own arguments; nothing
// below this file looks at `process.argv` again.
import { existsSync, mkdirSync, statSync } from "node:fs";
import { Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliModel, CodexCliModel, Connections, FileJournal, Ledger, ModelList, OllamaModel, Spool, SqliteJournal, SqliteProgress, ToolFailure, WayOut, loadJson, parsePrice, readConnections, readModels, realClock, type ConnectionsOptions, type Medium, type ModelFace, type ModelPort, type PurePort } from "@stem-cell/medium";
import { Quarantine } from "../../cell/src/canary.js";
import { loadDayLimit, loadDeploymentGrants, loadLayeredConfig, loadPolicy } from "../../cell/src/config.js";
import { refusing, refusingModel } from "../../cell/src/executors.js";
import { OrganismRegistry, cellRootOf, findCells, linkEngine } from "../../cell/src/genomes.js";
import { notLearnable } from "../../cell/src/learned.js";
import type { SchoolDeps } from "../../cell/src/lesson.js";
import { asksModel, loadManifest, type EffectClass, type StepDef } from "../../cell/src/manifest.js";
import { JailedFunctions } from "../../cell/src/pure.js";
import { Cell, type OpenOptions } from "../../cell/src/runtime.js";
import { NO_JAIL, canJail, loadSandboxPolicy, serverJail, unseenBy } from "../../cell/src/sandbox.js";
import { instanceFlag } from "./args.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const INSTANCE = resolve(instanceFlag(process.argv.slice(2)) ?? process.env.STEM_CELL_INSTANCE ?? ROOT);

/** What this process was started with, before the file below was read. */
export const GIVEN_ENV = { ...process.env };
/** This machine's secrets and switches, the same for a typed command as for a unit. What is set already wins. */
export const ENV_FILE = join(INSTANCE, ".env");
try {
  process.loadEnvFile(ENV_FILE);
} catch (e) {
  const { code } = e as NodeJS.ErrnoException;
  // inside the jail it is closed on purpose (own-process.ts)
  if (code !== "ENOENT" && process.env.STEM_CELL_SANDBOXED !== "1") console.error(`⚠️  ${ENV_FILE} cannot be read (${code}), so its settings are missing here`);
}

/** Everything, also what this process forgets a moment later because only the outside services have a use for it. */
const withEveryKey = { ...process.env };
/** Set for a worker that another process of ours has started: that one makes the calls and asks the models (own-process.ts). */
const { STEM_CELL_WAY_OUT_FD: pipe, STEM_CELL_WAY_OUT_MODELS: faces } = process.env;
delete process.env.STEM_CELL_WAY_OUT_FD;
delete process.env.STEM_CELL_WAY_OUT_MODELS;

/** The release, for `stemcell_build_info` — so a dashboard can tell a rollback from a restart. */
export const VERSION = loadJson<{ version?: string }>(join(ROOT, "package.json"), {}).version ?? "unknown";

/**
 * The posture of the console's acting routes, read once so the two doors cannot disagree.
 *
 * `emit` and `invoke` are default-deny (serve.ts): a token locks them, `STEM_CELL_CONSOLE_OPEN=1` says
 * out loud that this machine has one owner and they may run unlocked, and setting neither closes them.
 * Both windows read this same function — an operator who opens one and believes they opened both is
 * exactly the accident this is shaped to prevent.
 */
export const consoleGuard = (): { actionToken?: string; allowUnlockedActions?: boolean; readPassword?: string } => ({
  ...(process.env.STEM_CELL_CONSOLE_PASSWORD ? { readPassword: process.env.STEM_CELL_CONSOLE_PASSWORD } : {}),
  ...(process.env.STEM_CELL_CONSOLE_TOKEN ? { actionToken: process.env.STEM_CELL_CONSOLE_TOKEN } : {}),
  ...(process.env.STEM_CELL_CONSOLE_OPEN === "1" ? { allowUnlockedActions: true } : {}),
});

/** The workers that ship here plus this machine's own, `<instance>/genome/` (cell/src/genomes.ts). */
export const found = findCells(ROOT, INSTANCE);
export const cellNames = found.cells.map((c) => c.name);
export const rootOf = (name: string): string => cellRootOf(ROOT, INSTANCE, name);
if (found.cells.some((c) => c.own)) linkEngine(ROOT, INSTANCE);

/**
 * The journal, indexed — and the handover, so an instance that has been running does not forget what it
 * measured. Stability, codability and the human inbox are all computed from this store; a switch that
 * silently emptied it would look like a successful upgrade.
 */
function journal(): SqliteJournal {
  const db = new SqliteJournal(join(INSTANCE, "out", "events.sqlite"));
  const legacy = join(INSTANCE, "out", "events.jsonl");
  if (existsSync(legacy)) {
    const moved = db.importFrom(new FileJournal(legacy).readRaw());
    if (moved) console.log(`· journal: ${moved} event(s) carried over from events.jsonl (kept on disk, no longer written)`);
  }
  return db;
}

/** Runs the code that this machine has learned. No jail stands inside a jail, and where none stands such code is not run. */
function functions(out: PurePort | undefined): { pure?: PurePort } {
  if (process.env.STEM_CELL_SANDBOXED === "1") return out ? { pure: out } : {};
  return canJail() ? { pure: new JailedFunctions() } : {};
}

export function medium(): Medium {
  const dayLimitUsd = loadDayLimit(ROOT, INSTANCE);
  const out = pipe ? new WayOut(new Socket({ fd: Number(pipe), readable: true, writable: true })) : undefined;
  return {
    delivery: new Spool(join(INSTANCE, "out", "bus.sqlite")),
    journal: journal(),
    // Only a process that was TOLD the limit sets it. Every command used to write its own default here, so the
    // minute timer, which has no such variable, put a budget of one dollar back to five (found 2026-12-22).
    budget: new Ledger(join(INSTANCE, "out", "budget.sqlite"), {
      ...(process.env.STEM_CELL_BUDGET ? { limitUsd: Number(process.env.STEM_CELL_BUDGET) } : { defaultLimitUsd: 5 }),
      ...(dayLimitUsd !== undefined ? { dayLimitUsd } : {}),
    }),
    clock: realClock,
    progress: new SqliteProgress(join(INSTANCE, "out", "progress.sqlite")),
    // The model port is OPT-IN, and the default still refuses to be called: a command that can quietly
    // spend money is a command someone runs twice. `needs = ["model"]` is a presence check at boot, so
    // the refusing port keeps health honest on a machine that has no model at all — the question and the
    // spending are different things (2026-08-02).
    //
    // A deployment turns spending ON by naming a local agent CLI: STEM_CELL_MODEL_CMD=claude, optionally
    // STEM_CELL_MODEL=<model id>. Nothing here holds an API key; the CLI already has whatever credential
    // the machine owner gave it, which is the point (see medium/src/model-cli.ts).
    //
    // Which adapter is chosen by the binary's name: a command called `codex` (or ending in /codex) speaks
    // the Codex event protocol; anything else is treated as the Claude CLI. Same port, same cells, one line
    // of config (2026-09-08). Codex names tokens and no dollars: on a subscription a call costs none, and with
    // an API key the price list in STEM_CELL_MODEL_PRICE turns tokens into money (medium/src/model-price.ts).
    //
    // `ollama` is a model on the owner's own machine (medium/src/model-ollama.ts): nothing is spent and nothing leaves.
    //
    // Without the variable the machine's own list decides (2026-12-23): out/config/models.json, `stem-cell models`.
    // A timer reads it as well as a console does, and a worker may be given another model than the rest.
    ...(!out ? chosenModels() : faces ? modelsBehind(out, JSON.parse(faces) as Faces) : { model: refusingModel }),
    tools: out ?? connections(),
    ...functions(out),
  };
}

export const CONNECTIONS_FILE = join(INSTANCE, "out", "config", "connections.json");
let services: Connections | undefined;

/** The outside services of this machine (medium/src/connections.ts). A mistake in the list stops the calls and nothing else. */
export function connections(anew?: NonNullable<ConnectionsOptions["times"]>): Connections {
  if (services && !anew) return services;
  const o = { env: { ...withEveryKey, ...process.env }, start: inItsJail, ...(anew ? { times: anew } : {}) };
  try {
    services = new Connections(readConnections(CONNECTIONS_FILE), o);
  } catch (e) {
    services = new Connections({ servers: {} }, { ...o, problem: (e as Error).message });
  }
  return services;
}

/** What to open for this program: the package it belongs to, because its libraries stand there, and never the whole home. */
function folderOf(file: string): string {
  const up = (d: string): string[] => ([homedir(), INSTANCE, "/tmp", "/"].includes(d) ? [] : [d, ...up(dirname(d))]);
  const folders = up(statSync(file).isDirectory() ? file : dirname(file));
  return folders.find((d) => ["package.json", "pyproject.toml", "requirements.txt", "pyvenv.cfg"].some((f) => existsSync(join(d, f)))) ?? folders[0] ?? file;
}

/** Where the workers run in a jail, a program that holds a key runs in one too, in another (cell/src/sandbox.ts). */
const inItsJail: NonNullable<ConnectionsOptions["start"]> = (name, at, c) => {
  if (c.jail === false || loadSandboxPolicy(ROOT, INSTANCE).mode !== "bwrap") return at;
  if (!canJail()) throw new ToolFailure(NO_JAIL, "closed");
  const own = join(INSTANCE, "out", "connections", name);
  mkdirSync(own, { recursive: true, mode: 0o700 });
  const full = (folders: string[] = []): string[] => folders.map((f) => f.replace(/^~(?=\/)/, homedir()));
  const spec = { own, instance: INSTANCE, home: homedir(), nodeDir: dirname(dirname(process.execPath)), reads: full(c.reads), writes: full(c.writes) };
  const line = [at.command, ...(at.args ?? [])];
  const unseen = unseenBy(spec, line.flatMap((a) => /\/.*/s.exec(a) ?? [])); // also in "--config=/home/…"
  const folder = unseen && folderOf(unseen);
  const hint = folder && `It runs in a jail that does not show ${unseen}. To open the folder for it: stem-cell connect open ${name} ${/\s/.test(folder) ? `'${folder}'` : folder}`;
  return { ...at, command: "bwrap", args: [...serverJail(spec), "--", ...line], ...(hint ? { hint } : {}) };
};

export const MODELS_FILE = join(INSTANCE, "out", "config", "models.json");

/** A mistake in the list stops the asking and nothing else, so it is kept as words for whoever would ask. */
export function modelList(): { list?: ModelList; problem?: string } {
  try {
    return { list: new ModelList(readModels(MODELS_FILE), Number(process.env.STEM_CELL_MODEL_TIMEOUT_MS) || undefined) };
  } catch (e) {
    return { problem: (e as Error).message };
  }
}

export type Models = Required<Pick<Medium, "model">> & Pick<Medium, "models">;

export function chosenModels(): Models {
  const { list, problem } = modelList();
  const own = list?.default === undefined ? undefined : list.port(list.default);
  const command = process.env.STEM_CELL_MODEL_CMD;
  return { model: command ? modelFor(command) : (own ?? (problem ? refusing(problem) : refusingModel)), ...(list ? { models: list } : {}) };
}

/** The models of this machine as a worker's process hears of them: it knows who they are, and asks them through the pipe. */
interface Faces {
  own: ModelFace;
  listed: Record<string, ModelFace>;
  chosen?: string;
}

const faceOf = ({ name, provider, onPlan, own }: ModelPort): ModelFace => ({ name, ...(provider !== undefined ? { provider } : {}), ...(onPlan ? { onPlan } : {}), ...(own ? { own } : {}) });

export const facesOf = ({ model, models }: Models): Faces => ({
  own: faceOf(model),
  listed: Object.fromEntries((models?.names() ?? []).map((n) => [n, faceOf(models!.port(n)!)])),
  ...(models?.default !== undefined ? { chosen: models.default } : {}),
});

const modelsBehind = (out: WayOut, { own, listed, chosen }: Faces): Models => ({
  model: out.model(own),
  models: { ...(chosen !== undefined ? { default: chosen } : {}), names: () => Object.keys(listed), port: (n) => (Object.hasOwn(listed, n) ? out.model(listed[n]!, n) : undefined) },
});

/** The tool named in STEM_CELL_MODEL_CMD, wrapped in the adapter that speaks its protocol. */
function modelFor(command: string): ModelPort {
  const opts = {
    ...(process.env.STEM_CELL_MODEL ? { model: process.env.STEM_CELL_MODEL } : {}),
    ...(process.env.STEM_CELL_MODEL_TIMEOUT_MS ? { timeoutMs: Number(process.env.STEM_CELL_MODEL_TIMEOUT_MS) } : {}),
  };
  const { STEM_CELL_MODEL_PRICE: price, OLLAMA_HOST: host, OLLAMA_CONTEXT_LENGTH: room } = process.env;
  switch (basename(command)) {
    case "codex":
      return new CodexCliModel({ command, ...opts, ...(price ? { price: parsePrice(price) } : {}) });
    case "ollama":
      return new OllamaModel({ ...opts, ...(host ? { host } : {}), ...(Number(room) > 0 ? { leastRoom: Number(room) } : {}) });
    default:
      return new CliModel({ command, ...opts });
  }
}

export const grantsNow = (): EffectClass[] => loadDeploymentGrants(ROOT, INSTANCE) as EffectClass[];
export const grants = grantsNow();
export const registry = existsSync(join(ROOT, "registry", "cells.toml")) ? new OrganismRegistry(join(ROOT, "registry", "cells.toml"), ROOT, INSTANCE) : undefined;
export const quarantine = new Quarantine(join(INSTANCE, "out", "quarantine.json"));

export const open = (name: string, m: Medium, o: Pick<OpenOptions, "hurry"> = {}) =>
  Cell.open({ cellRoot: rootOf(name), orgRoot: ROOT, instanceRoot: INSTANCE, medium: m, grants, quarantine, ...(registry ? { registry } : {}), ...o });

/** Is this worker switched on in this deployment? */
export const isOn = (name: string): boolean => loadLayeredConfig<{ enabled?: boolean }>(ROOT, rootOf(name), {}, { cellName: name, instanceRoot: INSTANCE }).enabled !== false;

/** The steps of a worker that ask a model. No such worker, or none that asks, is an error in words. */
export function stepsThatAsk(name: string | undefined, usage: string): StepDef[] {
  if (!name || !cellNames.includes(name)) throw new Error(`${usage} — ${name ? `there is no worker "${name}"` : "which worker?"}`);
  const steps = loadManifest(join(rootOf(name), "cell.toml")).steps.filter(asksModel);
  if (!steps.length) throw new Error(`${name} asks no model: it does what its steps and its settings say (out/config/cells/${name}.json)`);
  return steps;
}

/** `<cell>/<step>`, opened: for the commands that try something on one step. */
export async function openStep(target: string | undefined, m: Medium, usage: string): Promise<{ cell: Cell; step: StepDef; at: string }> {
  const [name, stepName] = (target ?? "").split("/");
  if (!name || !stepName) throw new Error(usage);
  const cell = await open(name, m);
  const step = cell.manifest.steps.find((s) => s.name === stepName);
  if (!step) throw new Error(`${name} has no step "${stepName}": it has ${cell.manifest.steps.map((s) => s.name).join(", ")}`);
  return { cell, step, at: `${name}/${stepName}` };
}

/** The routing table, for a command that cannot do anything without one. */
export function requireRegistry(): OrganismRegistry {
  if (!registry) throw new Error("no registry — run: npx tsx scripts/gen-catalog.ts");
  return registry;
}

export const stepsOf = (cell: string): StepDef[] => loadManifest(join(rootOf(cell), "cell.toml")).steps;

/** A step that may have code of this machine in front of its model (cell/src/learned.ts), by the name a person types. */
export function learnable(target: string | undefined, usage: string): { cell: string; step: StepDef; at: string } {
  const [cell, name] = (target ?? "").split("/");
  if (!cell || !name) throw new Error(usage);
  if (!cellNames.includes(cell)) throw new Error(`there is no worker "${cell}"`);
  const step = stepsOf(cell).find((s) => s.name === name);
  if (!step) throw new Error(`${cell} has no step "${name}": it has ${stepsOf(cell).map((s) => s.name).join(", ")}`);
  const never = notLearnable(step);
  if (never) throw new Error(`${target} cannot become code: ${never}`);
  return { cell, step, at: `${cell}/${name}` };
}

/** What it takes to examine code, for a typed command that does it without a worker (cell/src/lesson.ts). */
export const school = (m: Medium): SchoolDeps => ({
  orgRoot: ROOT,
  instanceRoot: INSTANCE,
  journal: m.journal,
  policy: loadPolicy(ROOT, INSTANCE),
  quarantine,
  now: Date.now,
  modelOf: () => undefined,
  ...(m.pure ? { pure: m.pure } : {}),
});
