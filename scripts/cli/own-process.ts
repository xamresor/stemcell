// A worker in a process of its own: in the jail where this machine wants one (cell/src/sandbox.ts), and without the
// secrets that only other workers declared. What it wants from an outside service or from a model is asked for here,
// where the keys and the logins are, and code that a model wrote is run from here (medium/src/way-out.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { ModelFailure, serveWorker, type ModelCall, type ModelResult, type ToolCall } from "@stem-cell/medium";
import { ownGenomeDir } from "../../cell/src/genomes.js";
import { loadManifest } from "../../cell/src/manifest.js";
import { JailedFunctions } from "../../cell/src/pure.js";
import { NO_JAIL, bwrapArgs, canJail, dropForeignSecrets, loadSandboxPolicy, seenFrom, type JailSpec, type SandboxPolicy } from "../../cell/src/sandbox.js";
import { INSTANCE, ROOT, cellNames, chosenModels, connections, facesOf, modelList, rootOf, type Models } from "./context.js";

const SCRIPT = join(ROOT, "scripts", "stem-cell.ts");
const inside = process.env.STEM_CELL_SANDBOXED === "1";
const policy = (): SandboxPolicy => loadSandboxPolicy(ROOT, INSTANCE);
const manifestOf = (name: string) => loadManifest(join(rootOf(name), "cell.toml"));
const asksOne = (name: string): boolean => manifestOf(name).needs.includes("model");

/** It makes workers of this machine: its model's files go into <instance>/genome (cell-smith). */
const makesWorkers = (name: string): boolean => {
  const { steps, effects } = manifestOf(name);
  return effects.includes("territory.write") && steps.some((s) => s.files_to?.startsWith("{{paths.instanceRoot}}/genome"));
};

/** Does this machine want its workers jailed, and is this process not in the jail yet? */
export const wantsJail = (): boolean => !inside && policy().mode === "bwrap";

/** Does this command open a door to the pages? A worker that stays in memory does so only when it has one. */
const opensDoor = (command: string | undefined, names: string[]): boolean =>
  command === "console" || command === "serve" || (command === "cell" && names.some((n) => manifestOf(n).serve !== undefined));

/**
 * What only others have a use for goes: the secrets of other workers, the keys of the outside services, the keys of the
 * models when no question to one is asked from this process, and the keys of the door when this command opens none. With
 * those a worker could press the owner's buttons.
 */
export function forgetForeign(names: string[], env: Record<string, string | undefined> = process.env, command = process.argv[2]): void {
  const { list } = modelList();
  const modelKeys = (list?.names() ?? []).flatMap((n) => list!.entry(n)!.key_env ?? []);
  const declared = (n: string) => manifestOf(n).health?.env ?? [];
  const asksHere = env === process.env && names.some(asksOne);
  dropForeignSecrets(env, [...names.flatMap(declared), ...(asksHere ? modelKeys : [])], [connections().variables(), modelKeys, ...cellNames.map(declared), ...(opensDoor(command, names) ? [] : [["STEM_CELL_CONSOLE_PASSWORD", "STEM_CELL_CONSOLE_TOKEN"]])]);
}

/** Fail CLOSED: a deployment that asked for a jail and has no bubblewrap gets no worker, not an unjailed one. */
function jailFor(names: string[], sandbox: SandboxPolicy): JailSpec {
  if (!canJail()) throw new Error(`${NO_JAIL}: ${names.join(", ")}`);
  for (const d of [join(INSTANCE, "out", "config"), join(INSTANCE, "out", "connections"), join(INSTANCE, "out", "learned"), ...names.flatMap((n) => [join(INSTANCE, "out", "cells", n), join(INSTANCE, "runs", n)])]) mkdirSync(d, { recursive: true });
  const env = join(INSTANCE, ".env");
  const makers = names.some(makesWorkers);
  if (makers) mkdirSync(ownGenomeDir(INSTANCE), { recursive: true });
  return {
    cells: names, root: ROOT, instance: INSTANCE, home: homedir(), nodeDir: dirname(dirname(process.execPath)),
    keepsCode: names.some((n) => manifestOf(n).steps.some((s) => s.action?.startsWith("code."))),
    // the pages share one process, and somebody has to be able to reach it
    offline: names.length === 1 && sandbox.offline.includes(names[0]!),
    extraWritable: [...(makers ? [realpathSync(ownGenomeDir(INSTANCE))] : []), ...names.flatMap((n) => sandbox.writable[n] ?? [])],
    extraReadable: [
      // `<instance>/genome` may be a link to a repository elsewhere in home, and home is empty in the jail
      ...(existsSync(ownGenomeDir(INSTANCE)) ? [realpathSync(ownGenomeDir(INSTANCE))] : []),
      ...names.flatMap((n) => sandbox.readable[n] ?? []),
    ],
    // the secrets of every worker of this machine stand in it; what these ones declared is in their environment
    ...(existsSync(env) ? { unreadable: [env] } : {}),
  };
}

/**
 * Who asks for a tool, and does its manifest name it? One worker in a process is known without asking. The pages share
 * one, and there is no wall between them (cell/src/sandbox.ts), so there each says its own name.
 */
const reallyAsks = (names: string[]) => (c: ToolCall): ToolCall => {
  const cell = names.includes(c.cell) ? c.cell : names[0]!;
  return { ...c, cell, named: manifestOf(cell).steps.some((s) => s.executor === "tool" && s.server === c.server && s.tool === c.tool) };
};

/**
 * Asks a model for a worker. Out here more can be read than in the worker's jail, so what the model may open is decided
 * here as well: with the tools that the manifest names, in the worker's own folder and in the ones that it sees itself.
 */
const asksFor = (names: string[], { model, models }: Models, jail: JailSpec | undefined) => async (c: ModelCall, of?: string): Promise<ModelResult> => {
  const port = of === undefined ? model : models?.port(of);
  const no = (why: string): ModelFailure => new ModelFailure(`the model was not asked: ${why}`, { costUsd: 0, askPerson: true });
  if (!port) throw no(`"${of}" is not in the list of this machine (stem-cell models)`);
  const cell = names.find((n) => rootOf(n) === c.cwd) ?? names[0]!;
  const { steps, needs } = manifestOf(cell);
  if (!needs.includes("model")) throw no(`${cell} does not name one in its needs`);
  const tools = (c.tools ?? []).filter((t) => steps.some((s) => s.tools?.includes(t)));
  const mcpTools = (c.mcpTools ?? []).filter((t) => steps.some((s) => s.mcp_tools?.includes(t)));
  const mcpConfig = join(INSTANCE, "out", "config", "mcp", `${cell}.json`);
  const readDirs = (c.readDirs ?? []).filter((d) => existsSync(d)).map((d) => realpathSync(d));
  const shut = jail && readDirs.find((d) => !seenFrom(jail, d));
  if (shut) throw no(`${cell} works in a jail that does not show ${shut}, or that folder holds secrets of this machine. The owner opens a folder for it in out/config/organism.json: "sandbox": {"readable": {"${cell}": ["<folder>"]}}`);
  return port.call({
    ...{ prompt: c.prompt, capUsd: c.capUsd, cwd: rootOf(cell) },
    ...(c.signal ? { signal: c.signal } : {}),
    ...(c.model !== undefined ? { model: c.model } : {}),
    ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
    ...(tools.length ? { tools, readDirs } : {}),
    ...(mcpTools.length && existsSync(mcpConfig) ? { mcpTools, mcpConfig } : {}),
  });
};

/**
 * Starts `stem-cell <argv>` for these workers, on a leash: a pipe that this process holds. A stop lets go of it, and
 * the worker finishes the message it is at. A signal would not do: it kills bubblewrap, or the model tool that is
 * writing an answer already paid for. And when this process dies, the leash is let go of too.
 */
export function startWorkers(names: string[], argv: string[]): ChildProcess {
  const sandbox = policy();
  const jail = sandbox.mode === "bwrap" && !inside ? jailFor(names, sandbox) : undefined;
  const models = chosenModels();
  const env: Record<string, string | undefined> = {
    ...process.env, STEM_CELL_INSTANCE: INSTANCE, STEM_CELL_LEASH: "1", STEM_CELL_WAY_OUT_FD: "3",
    ...(names.some(asksOne) ? { STEM_CELL_WAY_OUT_MODELS: JSON.stringify(facesOf(models)) } : {}),
    ...(jail ? { STEM_CELL_SANDBOXED: "1" } : {}),
  };
  forgetForeign(names, env, argv[0]);
  const node = [process.execPath, ...process.execArgv, SCRIPT, ...argv];
  const [command, ...args] = jail ? ["bwrap", ...bwrapArgs(jail), "--", ...node] : node;
  // its own process group: Ctrl-C in a terminal reaches this process only, and a hung worker can be ended whole
  const child = spawn(command!, args, { stdio: ["pipe", "inherit", "inherit", "pipe"], detached: true, env, cwd: ROOT });
  child.stdin!.on("error", () => {});
  serveWorker(child.stdio[3] as Duplex, { tools: connections(), who: reallyAsks(names), pure: new JailedFunctions(), model: asksFor(names, models, jail) });
  return child;
}

export const askToStop = (child: ChildProcess): void => void child.stdin!.end();

export const ended = (child: ChildProcess): Promise<number> => new Promise((done, failed) => child.once("error", failed).once("exit", (code) => done(code ?? 1)));

/** A command that has said nothing about it just ends, as it does at Ctrl-C. */
let letGo = (): void => process.exit(130);
if (process.env.STEM_CELL_LEASH === "1") process.stdin.once("close", () => letGo()).resume().unref();
delete process.env.STEM_CELL_LEASH; // what this process starts is not on it

// Ctrl-C reaches this process alone: the workers and the model tools have groups of their own. So it ends in order, and
// takes along what it has started (medium/src/process.ts).
process.once("SIGINT", () => {
  process.on("SIGINT", () => process.exit(130));
  letGo();
});

/** `stop` is called when somebody asks this process to end. A second Ctrl-C ends it at once. */
export function whenAskedToStop(stop: () => void): void {
  letGo = stop;
  process.on("SIGTERM", stop); // systemd may say it twice, and the second time must not cut the work short
}

/** This very command again, inside the jail. This process only passes on the wish to stop, and the answer. */
export async function goIntoJail(names: string[], argv: string[] = process.argv.slice(2)): Promise<number> {
  const child = startWorkers(names, argv);
  whenAskedToStop(() => askToStop(child));
  return ended(child);
}
