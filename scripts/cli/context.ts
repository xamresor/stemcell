// What every command stands on: which checkout, which instance, which workers, which stores.
//
// Read once, when the process starts. A command is a function of the medium and its own arguments; nothing
// below this file looks at `process.argv` again.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliModel, CodexCliModel, FileJournal, Ledger, Spool, SqliteJournal, loadJson, realClock, type Medium, type ModelPort } from "@stem-cell/medium";
import { Quarantine } from "../../cell/src/canary.js";
import { loadDeploymentGrants } from "../../cell/src/config.js";
import { refusingModel } from "../../cell/src/executors.js";
import { OrganismRegistry, cellRootOf, findCells, linkEngine } from "../../cell/src/genomes.js";
import type { EffectClass } from "../../cell/src/manifest.js";
import { Cell } from "../../cell/src/runtime.js";
import { instanceFlag } from "./args.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const INSTANCE = resolve(instanceFlag(process.argv.slice(2)) ?? process.env.STEM_CELL_INSTANCE ?? ROOT);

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

export function medium(): Medium {
  return {
    delivery: new Spool(join(INSTANCE, "out", "bus.sqlite")),
    journal: journal(),
    // Only a process that was TOLD the limit sets it. Every command used to write its own default here, so the
    // minute timer, which has no such variable, put a budget of one dollar back to five (found 2026-12-22).
    budget: new Ledger(join(INSTANCE, "out", "budget.sqlite"), process.env.STEM_CELL_BUDGET ? { limitUsd: Number(process.env.STEM_CELL_BUDGET) } : { defaultLimitUsd: 5 }),
    clock: realClock,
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
    // the Codex event protocol and bills a subscription (costUsd 0, tokens kept); anything else is treated
    // as the Claude CLI. Same port, same cells, one line of config (2026-09-08).
    model: process.env.STEM_CELL_MODEL_CMD ? cliModelFor(process.env.STEM_CELL_MODEL_CMD) : refusingModel,
  };
}

/** The local agent CLI named in STEM_CELL_MODEL_CMD, wrapped in the adapter that speaks its protocol. */
function cliModelFor(command: string): ModelPort {
  const opts = {
    command,
    ...(process.env.STEM_CELL_MODEL ? { model: process.env.STEM_CELL_MODEL } : {}),
    ...(process.env.STEM_CELL_MODEL_TIMEOUT_MS ? { timeoutMs: Number(process.env.STEM_CELL_MODEL_TIMEOUT_MS) } : {}),
  };
  return /(^|\/)codex$/.test(command) ? new CodexCliModel(opts) : new CliModel(opts);
}

export const grants = loadDeploymentGrants(ROOT, INSTANCE) as EffectClass[];
export const registry = existsSync(join(ROOT, "registry", "cells.toml")) ? new OrganismRegistry(join(ROOT, "registry", "cells.toml"), ROOT, INSTANCE) : undefined;
export const quarantine = new Quarantine(join(INSTANCE, "out", "quarantine.json"));

export const open = (name: string, m: Medium) =>
  Cell.open({ cellRoot: rootOf(name), orgRoot: ROOT, instanceRoot: INSTANCE, medium: m, grants, quarantine, ...(registry ? { registry } : {}) });

/** The routing table, for a command that cannot do anything without one. */
export function requireRegistry(): OrganismRegistry {
  if (!registry) throw new Error("no registry — run: npx tsx scripts/gen-catalog.ts");
  return registry;
}
