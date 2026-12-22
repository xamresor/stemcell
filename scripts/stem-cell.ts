#!/usr/bin/env tsx
// The organism's one command. Deliberately thin: everything it does, it does by building an envelope
// and handing it to layer 2, exactly like a sibling cell would.
//
//   stem-cell health                          would every cell work here?
//   stem-cell check [<cell>...]               types, tests, layer rule for the workers in <instance>/genome/
//   stem-cell tick <type> [--period day]      put one occasion on the wire (idempotent by time bucket)
//   stem-cell due                             every occasion whose time has come — cron calls this
//   stem-cell run <cell> [--json '{...}']     enter one cell by parameters
//   stem-cell pump [<cell>] [--max 10]        work the queue
//   stem-cell console [--port N]              every window in THIS process — development, one command
//   stem-cell cell <name>[:copy]              one cell as its own process: work the queue, and (copy 1) serve
//   stem-cell door [--port N]                 the door, proxying to whatever cells are running
//   stem-cell serve <cell> [--port N]         the same door, mounting one cell — for debugging one window
//   stem-cell inbox                           what is waiting for a person
//   stem-cell codes                           trouble codes currently standing
//   stem-cell cost [--json]                   the cheapening loop: which steps have earned "codable"
//   stem-cell trust <cell>/<step>             clear a de-optimized step — a HUMAN act, on purpose
//   stem-cell mcp                             a read-only MCP server on stdio: workers, runs, what waits
//
// `run` is the parameter door from docs/LAYERS.md R1 — and it is not a shortcut past anything: it
// enqueues and then works the queue, so the record, the budget and the idempotency check are the
// same as for a message that arrived on its own.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FileJournal, Ledger, Spool, SqliteJournal, loadJson, realClock, type Medium, type ModelPort } from "@stem-cell/medium";
import { Cell } from "../cell/src/runtime.js";
import { registryDrift } from "../cell/src/registry.js";
import { loadDeploymentGrants } from "../cell/src/config.js";
import { checkCell, renderHealth } from "../cell/src/health.js";
import { checkPin } from "../cell/src/landing.js";
import { makeTick, type Period } from "../cell/src/pulse.js";
import { dueNow, validateSchedule } from "../cell/src/schedule.js";
import { fanOut } from "../cell/src/routing.js";
import { humanInbox } from "../cell/src/projections.js";
import { readCodes } from "../cell/src/diagnostics.js";
import { renderVerdicts, stepVerdicts } from "../cell/src/verdicts.js";
import { loadPolicy } from "../cell/src/config.js";
import { renderTimings, runTimings, stepTimings } from "../cell/src/timings.js";
import { loadManifest, type EffectClass } from "../cell/src/manifest.js";
import { Quarantine } from "../cell/src/canary.js";
import { refusingModel } from "../cell/src/executors.js";
import { CliModel } from "../medium/src/model-cli.js";
import { CodexCliModel } from "../medium/src/model-codex.js";
import { serveCellSocket, serveConsole, serveDoor, socketPathFor } from "../cell/src/serve.js";
import { Liveness, judgeCopies, readHeartbeats } from "../cell/src/liveness.js";
import { handleMcp } from "../cell/src/mcp.js";
import { bwrapArgs, dropForeignSecrets, loadSandboxPolicy } from "../cell/src/sandbox.js";
import { loadLayeredConfig } from "../cell/src/config.js";
import { OrganismRegistry, cellRootOf, findCells, linkEngine, ownGenomeDir } from "../cell/src/genomes.js";
import { checkOwn } from "./check-own.js";
import { createInterface } from "node:readline";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const command = argv[0] ?? "health";

/** One screen for a person or an agent who has not read the source. Keep it in step with the cases below. */
const HELP = `stem-cell <command> [args]   (instance: --instance <dir> or STEM_CELL_INSTANCE, default: this checkout)

First look (no model, no keys):   npm run try
Agents: skills/stem-cell/SKILL.md

  health [cell...]          is every worker (or only these) ready to work here; exit 1 if not
  check [cell...]           types, tests and layer rule for this machine's own workers (<instance>/genome/)
  run <cell> [--json '{}']  run one worker now with this input; its result goes on the queue
  pump [cell] [--max N]     let workers take the messages waiting for them
  tick <type> [--period P]  put a scheduled reason to work on the queue
  due                       which scheduled reasons to work have come
  cell <cell>[:copy]        keep one worker running as its own process (systemd starts this)
  console [--port N]        the workers' pages and HTTP routes on one door
  door | serve | supervise  serving and process supervision for a landed install
  inbox                     what waits for a human decision
  codes                     trouble codes the workers raised
  cost | time | trust       which model steps could become code; timings; trust per step
  mcp                       read-only MCP server on stdio: workers, runs, waiting

A model is off until STEM_CELL_MODEL_CMD=claude or =codex names a logged-in CLI.`;
// Under MCP, stdout IS the protocol: one stray "journal carried over" line and the client drops the
// connection. Everything this process says for a human goes to stderr from here on.
if (command === "mcp") console.log = (...a: unknown[]) => console.error(...a);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const INSTANCE = resolve(flag("instance") ?? process.env.STEM_CELL_INSTANCE ?? ROOT);

/** The release, for `stemcell_build_info` — so a dashboard can tell a rollback from a restart. */
const VERSION = loadJson<{ version?: string }>(join(ROOT, "package.json"), {}).version ?? "unknown";

/**
 * The posture of the console's acting routes, read once so the two doors cannot disagree.
 *
 * `emit` and `invoke` are default-deny (serve.ts): a token locks them, `STEM_CELL_CONSOLE_OPEN=1` says
 * out loud that this machine has one owner and they may run unlocked, and setting neither closes them.
 * Both windows read this same function — an operator who opens one and believes they opened both is
 * exactly the accident this is shaped to prevent.
 */
const consoleGuard = (): { actionToken?: string; allowUnlockedActions?: boolean; readPassword?: string } => ({
  ...(process.env.STEM_CELL_CONSOLE_PASSWORD ? { readPassword: process.env.STEM_CELL_CONSOLE_PASSWORD } : {}),
  ...(process.env.STEM_CELL_CONSOLE_TOKEN ? { actionToken: process.env.STEM_CELL_CONSOLE_TOKEN } : {}),
  ...(process.env.STEM_CELL_CONSOLE_OPEN === "1" ? { allowUnlockedActions: true } : {}),
});

/** The workers that ship here plus this machine's own, `<instance>/genome/` (cell/src/genomes.ts). */
const found = findCells(ROOT, INSTANCE);
const cellNames = found.cells.map((c) => c.name);
const rootOf = (name: string): string => cellRootOf(ROOT, INSTANCE, name);
if (found.cells.some((c) => c.own)) linkEngine(ROOT, INSTANCE);
// `health` and `check` print these as red lines of their own; everywhere else silence would look like "it runs"
if (command !== "health" && command !== "check") for (const b of found.broken) console.error(`⚠️  ${b.name} (${b.root}) is not used: ${b.problem}`);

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

function medium(): Medium {
  return {
    delivery: new Spool(join(INSTANCE, "out", "bus.sqlite")),
    journal: journal(),
    budget: new Ledger(join(INSTANCE, "out", "budget.sqlite"), { limitUsd: Number(process.env.STEM_CELL_BUDGET ?? 5) }),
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

const grants = loadDeploymentGrants(ROOT, INSTANCE) as EffectClass[];
const registry = existsSync(join(ROOT, "registry", "cells.toml")) ? new OrganismRegistry(join(ROOT, "registry", "cells.toml"), ROOT, INSTANCE) : undefined;
const quarantine = new Quarantine(join(INSTANCE, "out", "quarantine.json"));

const open = (name: string, m: Medium) =>
  Cell.open({ cellRoot: rootOf(name), orgRoot: ROOT, instanceRoot: INSTANCE, medium: m, grants, quarantine, ...(registry ? { registry } : {}) });

async function main(): Promise<number> {
  const m = medium();
  try {
    switch (command) {
      case "help":
      case "--help":
      case "-h": {
        console.log(HELP);
        return 0;
      }

      case "health": {
        let worst = 0;
        // The pin, first. The manifest's hashes were checked once, at landing; what happens afterwards
        // is not an attack but a well-meant edit over ssh that nobody records. Say plainly what this
        // catches: accidents. On a machine whose owner is not us there is no protection from the
        // owner, and a check they can switch off is not a lock (docs/LAYERS.md R6).
        const pin = checkPin(INSTANCE, ROOT);
        if (pin.otherRelease) {
          // A pin describes one release. Saying so beats reporting every new file of a new version as drift.
          console.log(`· pinned for ${pin.forVersion}, and this tree is ${pin.version} — the pin says nothing about it until this release is switched to`);
        } else if (!pin.pinned) console.log("· not pinned — this tree was not landed, so drift cannot be detected");
        else if (pin.drift.length) {
          console.log(`❌ pin ${pin.version} — ${pin.drift.length} file(s) differ from what was landed:`);
          for (const d of pin.drift.slice(0, 10)) {
            const why =
              d.problem === "appeared"
                ? "appeared after the landing and nothing vouches for it"
                : d.problem;
            console.log(`    ✗ ${d.path} — ${why}`);
          }
          worst = 1;
        } else {
          const forged = pin.appeared.filter((a) => a.signedBy);
          console.log(
            `· pin ${pin.version} intact` +
              (forged.length ? ` · ${forged.length} file(s) forged here and signed by this instance: ${forged.slice(0, 3).map((a) => a.path).join(", ")}${forged.length > 3 ? "…" : ""}` : ""),
          );
        }

        // The routing table, second. A stale registry is the one failure that keeps every green light
        // green: manifests parse, cells boot, probes pass, and envelopes quietly stop arriving.
        const manifests = cellNames.map((n) => loadManifest(join(rootOf(n), "cell.toml")));
        if (!registry) console.log("· no registry — run: npx tsx scripts/gen-catalog.ts");
        else {
          const drift = registryDrift(registry.all(), manifests);
          if (drift.length) {
            console.log(`❌ registry disagrees with the manifests — delivery would break silently:`);
            for (const d of drift) console.log(`    ✗ ${d.cell}: ${d.problem}`);
            worst = 1;
          } else console.log(`· registry matches ${manifests.length} manifest(s)`);
        }

        // Which windows are actually up. Information, never a verdict: a cell that is not running is not
        // unhealthy, it is stopped — and "would every cell work here" is a different question from "is
        // anything running right now". Once a cell can be its own process, though, somebody has to be able
        // to ask the second one, and health is where they will look.
        const windows = manifests.filter((mf) => mf.serve).map((mf) => mf.name);
        const live = windows.filter((n) => existsSync(join(INSTANCE, "out", "sockets", `${n}.sock`)));
        if (windows.length) {
          console.log(
            live.length
              ? `· windows running as their own process: ${live.join(", ")}${live.length < windows.length ? ` · not running: ${windows.filter((n) => !live.includes(n)).join(", ")}` : ""}`
              : "· no cell is running as its own process (single-process mode, or nothing started)",
          );
        }

        // `health <cell>...` checks only those workers: a fresh clone ships 35, and the ones that need a
        // grant, a path or an account stay red until this machine gives them one. That is not a broken install.
        const only = argv.slice(1).filter((a) => !a.startsWith("--") && a !== flag("instance"));
        const unknown = only.filter((n) => !cellNames.includes(n) && !found.broken.some((b) => b.name === n));
        if (unknown.length) throw new Error(`no such worker: ${unknown.join(", ")} — the workers are in genome/ and ${ownGenomeDir(INSTANCE)}/`);
        const own = found.cells.filter((c) => c.own);
        if (own.length) console.log(`· ${own.length} worker(s) of this machine, from ${ownGenomeDir(INSTANCE)}: ${own.map((c) => c.name).join(", ")}`);
        for (const b of found.broken.filter((x) => !only.length || only.includes(x.name))) {
          console.log(`❌ ${b.name}\n    ✗ ${b.root}: ${b.problem}`);
          worst = 1;
        }
        for (const name of only.length ? only.filter((n) => cellNames.includes(n)) : cellNames) {
          const manifest = loadManifest(join(rootOf(name), "cell.toml"));
          // open() applies the boot gate, so a cell whose effects are not granted fails here rather
          // than reporting healthy and dying on its first envelope
          let cell;
          try {
            cell = await open(name, m);
          } catch (e) {
            console.log(`❌ ${name}\n    ✗ boot gate — ${e instanceof Error ? e.message : String(e)}`);
            worst = 1;
            continue;
          }
          const report = await checkCell({
            manifest,
            config: cell.config,
            paths: cell.paths,
            enabled: cell.enabled,
            grants,
            delivery: m.delivery,
          });
          console.log(renderHealth(report));
          if (!report.ok) worst = 1;
        }
        if (worst === 0) console.log("\n✅ healthy");
        else if (!pin.pinned) {
          // Not landed: this is a checkout, and nothing was about to be switched. Say what a red line means here.
          console.log("\n❌ not healthy — on a fresh checkout the workers that need a grant, a path or an account stay red;");
          console.log("   check the ones you use: stem-cell health <cell>, or see it work: npm run try");
        } else console.log("\n❌ not healthy — nothing was switched over");
        return worst;
      }

      case "check":
        return checkOwn(ROOT, INSTANCE, argv.slice(1).filter((a) => !a.startsWith("--") && a !== flag("instance")));

      case "tick": {
        const type = argv[1];
        if (!type) throw new Error("stem-cell tick <type> [--period minute|hour|day|week|none]");
        if (!registry) throw new Error("no registry — run: npx tsx scripts/gen-catalog.ts");
        const env = makeTick({ type, period: (flag("period") as Period) ?? "day", nowMs: Date.now() });
        // "pulse" is not a cell and owns nothing; it just hands an envelope to the contact rule
        const out = fanOut(m.delivery, registry, "pulse", env, { recordOutput: "if-new" });
        console.log(`⏱  ${type} → delivered ${out.delivered.length ? out.delivered.join(", ") : "(nobody consumes this)"}`);
        if (out.deduped.length) console.log(`   already had it this bucket: ${out.deduped.join(", ")}`);
        // A tick nobody consumes is a typo in a cron line or a type renamed on one side only, and it
        // is INVISIBLE otherwise: the CLI succeeded, the pulse "worked", and nothing ever ran. Its own
        // exit code, not 1, so a caller can tell "nobody was listening" from "the command broke".
        if (!out.delivered.length && !out.deduped.length) {
          console.log(`   nobody consumes ${type} — nothing ran. Check the type, or the registry.`);
          return 3;
        }
        return 0;
      }

      case "due": {
        // The scheduler, and deliberately not a daemon: cron or a systemd timer calls this once a minute
        // and the schedule — which lives with the INSTANCE, because a cadence is a fact about a machine —
        // says which occasions have come round. Every emission is keyed by its time bucket, so a daily
        // occasion asked for 1440 times a day is accepted once.
        if (!registry) throw new Error("no registry — run: npx tsx scripts/gen-catalog.ts");
        const raw = { ...loadJson<Record<string, unknown>>(join(ROOT, "config", "schedule.json"), {}), ...loadJson<Record<string, unknown>>(join(INSTANCE, "out", "config", "schedule.json"), {}) };
        const { schedule, problems } = validateSchedule(raw);
        if (problems.length) {
          for (const p of problems) console.error(`  ✗ ${p}`);
          throw new Error("the schedule does not parse — nothing was emitted, which is better than emitting the wrong thing");
        }
        const now = Date.now();
        const due = dueNow(schedule, now);
        if (!due.length) {
          console.log("nothing is due this minute");
          return 0;
        }
        let silent = 0;
        for (const entry of due) {
          const env = makeTick({ type: entry.emit, period: entry.every, nowMs: now });
          const out = fanOut(m.delivery, registry, "schedule", env, { recordOutput: "if-new" });
          const heard = out.delivered.length || out.deduped.length;
          if (!heard) silent++;
          console.log(
            `⏱  ${entry.emit.padEnd(28)} ${out.delivered.length ? `→ ${out.delivered.join(", ")}` : out.deduped.length ? `· already had it this ${entry.every}` : "· nobody consumes this"}`,
          );
        }
        // An occasion nobody consumes is a schedule that has outlived its cells, and it is invisible
        // otherwise: the command succeeds and nothing runs. Same exit code as a lone tick, same reason.
        return silent === due.length ? 3 : 0;
      }

      case "run": {
        const name = argv[1];
        if (!name || !cellNames.includes(name)) throw new Error(`stem-cell run <${cellNames.join("|")}>`);
        const payload = JSON.parse(flag("json") ?? "{}") as Record<string, unknown>;
        const cell = await open(name, m);
        const receipt = await cell.invoke(payload, { idempotencyKey: flag("key") ?? `cli:${name}:${Date.now()}` });
        console.log(`${receipt.status === "ok" ? "✅" : receipt.status === "refused" ? "·" : "🖐"} ${name} — ${receipt.status}${receipt.error ? `: ${receipt.error}` : ""}`);
        for (const s of receipt.steps) console.log(`    ${s.name} (${s.executor}) ${s.status} ${s.ms}ms${s.costUsd ? ` $${s.costUsd}` : ""}`);
        if (receipt.recordPath) console.log(`    record: ${receipt.recordPath}`);
        return receipt.status === "failed" ? 1 : 0;
      }

      case "pump": {
        // A misspelled name used to fall through to "every worker", which spends money on a typo.
        const asked = argv[1] && !argv[1].startsWith("--") ? argv[1] : undefined;
        if (asked && !cellNames.includes(asked)) throw new Error(`no such worker: ${asked}`);
        const names = asked ? [asked] : cellNames;
        const max = Number(flag("max") ?? 10);
        let handled = 0;
        for (const name of names) {
          // `pump` with no name walks every worker. One that this machine has not granted its effects
          // must not stop the others: on a fresh clone that turned the plain `pump` into exit 1
          // (found by a clean-room agent, 2026-12-19). Named, it still fails loudly.
          let cell;
          try {
            cell = await open(name, m);
          } catch (e) {
            if (names.length === 1) throw e;
            console.log(`  · ${name}: not opened here — ${(e instanceof Error ? e.message : String(e)).split(" — ")[0]!.replace(`${name}: `, "")}`);
            continue;
          }
          const receipts = await cell.pump(max);
          for (const r of receipts) console.log(`  ${name}: ${r.status}${r.error ? ` — ${r.error}` : ""}`);
          handled += receipts.length;
        }
        console.log(handled ? `\n${handled} message(s) handled` : "\nnothing was waiting");
        return 0;
      }

      case "console":
      case "serve": {
        // One door for the organism. `serve <cell>` is the same code path with one cell mounted — a
        // second implementation would be a second thing to keep in sync, and this one is not worth it.
        let names: string[];
        if (command === "serve") {
          const name = argv[1];
          if (!name || !cellNames.includes(name)) throw new Error(`stem-cell serve <${cellNames.join("|")}> [--port N] [--interval S] [--no-snapshot]`);
          names = [name];
        } else {
          names = [];
          for (const n of cellNames) {
            const manifest = loadManifest(join(rootOf(n), "cell.toml"));
            if (manifest.serve) names.push(n);
          }
          if (!names.length) throw new Error("no cell declares a [serve] block — there is no window to open");
        }
        const opened = [];
        const skipped: string[] = [];
        for (const n of names) {
          const cell = await open(n, m);
          if (!cell.manifest.serve) throw new Error(`${n} declares no [serve] block — there is no window to open`);
          // A cartridge switched off in this deployment gets no window. Mounting it would put a tab in the
          // nav that answers "disabled" — and the nav is supposed to be a projection of what is RUNNING,
          // not a list of what was shipped.
          if (!cell.enabled) {
            skipped.push(n);
            continue;
          }
          opened.push(cell);
        }
        if (!opened.length) throw new Error(`every cell with a window is switched off in this deployment (${skipped.join(", ")})`);
        console.log(`🧬 ${opened.length} window(s)${skipped.length ? ` · off here: ${skipped.join(", ")}` : ""}`);
        const byName = new Map(opened.map((c) => [c.manifest.name, c]));
        const serving = await serveConsole(opened, {
          journal: m.journal,
          clock: realClock,
          delivery: m.delivery,
          budget: m.budget, // for /_metrics: remaining, not just spent — anabiosis is what remaining hitting zero means
          version: VERSION,
          // The routes that DO something are closed unless this machine says otherwise — see consoleGuard.
          ...consoleGuard(),
          // an `emit` route may reach the wire: this is an operator's own window, on 127.0.0.1. The
          // sender is the cell whose route was hit — never "whoever produces this type", which would
          // credit the wrong cell the moment two of them produce one.
          emit: (cellName, type, payload, key) => {
            const owner = byName.get(cellName);
            if (!owner) throw new Error(`${cellName} is not mounted here`);
            return owner.send(type, payload, key);
          },
          ...(flag("port") ? { port: Number(flag("port")) } : {}),
          ...(flag("interval") ? { watchSeconds: Number(flag("interval")) } : {}),
          ...(argv.includes("--no-snapshot") ? { snapshot: false } : {}),
        });
        // Resident until Ctrl-C. The ports close in main()'s finally, after this resolves — a window
        // that leaves a SQLite lock behind is what makes the next start mysterious.
        await new Promise<void>((done) => {
          const stop = (): void => void serving.close().then(done, done);
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        console.log("\n· window closed");
        return 0;
      }

      case "cost": {
        // The cheapening loop's report. The engine has always run shadow, canary and acceptance; this is
        // the part a person reads, and its whole discipline is in one word: `unknown`. A step that is
        // merely STABLE has not earned "codable" — stability is candidacy, a clean shadow window is
        // proof, and absence of evidence is never a verdict.
        // BOTH of these threw at runtime until 2026-08-19 — `cost` on policy.codability, `codes` on
        // opts.confirmAfter — because the scripts were the one layer nobody typechecked.
        const verdicts = stepVerdicts(m.journal, loadPolicy(ROOT, INSTANCE));
        const held = quarantine.list();
        if (argv.includes("--json")) {
          console.log(JSON.stringify({ verdicts, quarantined: held }, null, 2));
          return 0;
        }
        if (!verdicts.length) {
          console.log("no steps have run yet — there is nothing to judge, and saying so is the point");
          return 0;
        }
        console.log(renderVerdicts(verdicts));
        const ready = verdicts.filter((v) => v.call === "codable");
        console.log(
          `\n${ready.length} step(s) have EARNED crystallization${ready.length ? `: ${ready.map((v) => `${v.cell}/${v.step}`).join(", ")}` : ""}` +
            `\n${verdicts.filter((v) => v.call === "unknown").length} unknown — not a no, a "we have not looked enough"`,
        );
        if (held.length) {
          console.log(`\n🚧 de-optimized (running on the model until a person looks):`);
          for (const q of held) console.log(`   ${q.cell}/${q.step} · since ${q.since} · ${q.reason}`);
          console.log(`   clear one with: stem-cell trust <cell>/<step>`);
        }
        return 0;
      }

      case "time": {
        // The money report's twin. `cost` asks which step has EARNED crystallization; this asks where the
        // seconds go - and both are projections of the same journal, so neither can flatter us.
        const since = flag("since");
        const cellFilter = flag("cell");
        const f = { ...(cellFilter ? { cell: cellFilter } : {}), ...(since ? { since } : {}) };
        const steps = stepTimings(m.journal, f);
        const runs = runTimings(m.journal, f);
        if (argv.includes("--json")) {
          console.log(JSON.stringify({ steps, runs: runs.slice(0, 20) }, null, 2));
          return 0;
        }
        console.log(renderTimings(steps, runs));
        return 0;
      }

      case "trust": {
        // Clearing is a HUMAN act. The organism may stop trusting a compiled path on its own — that is
        // cheap and reversible — but deciding the code is right again means somebody looked.
        const target = argv[1] ?? "";
        const [cell, step] = target.split("/");
        if (!cell || !step) throw new Error("stem-cell trust <cell>/<step> — e.g. trust task-intake/classify");
        if (quarantine.clear(cell, step)) console.log(`✅ ${cell}/${step} is trusted again — the compiled path runs on its next call`);
        else console.log(`nothing to clear: ${cell}/${step} was not de-optimized`);
        return 0;
      }

      case "cell": {
        // One cell, one process, one copy. Copies exist for WORK — parallelism is mitosis, which is why
        // `concurrency` is 1 in every manifest — and a page is not throughput, so only copy 1 serves a
        // window. Two copies drawing one page into a shared cellOut could tear the file.
        const spec = argv[1] ?? "";
        const [name, copyRaw] = spec.split(":");
        const copy = Number(copyRaw ?? "1");
        if (!name || !cellNames.includes(name) || !Number.isInteger(copy) || copy < 1) {
          throw new Error(`stem-cell cell <${cellNames.join("|")}>[:copy]  — e.g. cell task-intake:2`);
        }
        // Before anything of the cell runs: this process forgets the secrets only other cells declared.
        const declared = (n: string) => loadManifest(join(rootOf(n), "cell.toml")).health?.env ?? [];
        dropForeignSecrets(process.env, declared(name), cellNames.map(declared));
        const cell = await open(name, m);
        if (!cell.enabled) throw new Error(`${name} is switched off in this deployment — nothing to run`);

        // The jail (cell/src/sandbox.ts). Under `sandbox.mode = "bwrap"` this process starts itself again
        // inside bubblewrap and only relays signals; the copy inside does the work. Fail CLOSED: a deployment
        // that asked for a jail and has no bubblewrap gets no cell, not an unjailed one.
        const sandbox = loadSandboxPolicy(ROOT, INSTANCE);
        if (sandbox.mode === "bwrap" && process.env.STEM_CELL_SANDBOXED !== "1") {
          if (spawnSync("bwrap", ["--version"]).status !== 0) throw new Error(`sandbox.mode is "bwrap" here and bubblewrap is not installed — refusing to run ${name} outside the jail`);
          for (const d of [join(INSTANCE, "out", "cells", name), join(INSTANCE, "out", "config"), join(INSTANCE, "runs", name)]) mkdirSync(d, { recursive: true });
          const jail = bwrapArgs({
            cell: name, root: ROOT, instance: INSTANCE, home: homedir(), nodeDir: dirname(dirname(process.execPath)),
            needsModel: cell.manifest.needs.includes("model"),
            offline: sandbox.offline.includes(name),
            extraWritable: sandbox.writable[name] ?? [],
            // `<instance>/genome` may be a link to a repository elsewhere in home, and home is empty in the jail
            ...(existsSync(ownGenomeDir(INSTANCE)) ? { extraReadable: [realpathSync(ownGenomeDir(INSTANCE))] } : {}),
          });
          console.log(`🧬 ${name} copy ${copy} · in the jail${sandbox.offline.includes(name) ? " · offline" : ""}`);
          // detached = its own process group, so a stop reaches the cell INSIDE, not only bubblewrap — measured:
          // a signal to bubblewrap alone kills the inner process without letting it finish its run.
          const child = spawn("bwrap", [...jail, "--", process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
            stdio: "inherit", detached: true, env: { ...process.env, STEM_CELL_SANDBOXED: "1" },
          });
          const relay = (sig: NodeJS.Signals) => () => { try { process.kill(-child.pid!, sig); } catch { /* already gone */ } };
          process.on("SIGINT", relay("SIGINT"));
          process.on("SIGTERM", relay("SIGTERM"));
          return await new Promise<number>((done) => child.on("exit", (code, sig) => done(code ?? (sig ? 1 : 0))));
        }
        console.log(`🧬 ${name} copy ${copy}`);

        // The window, on a socket, and only for copy 1.
        let window: { close: () => Promise<void> } | undefined;
        if (copy === 1 && cell.manifest.serve) {
          window = await serveCellSocket(cell, {
            journal: m.journal,
            clock: realClock,
            delivery: m.delivery,
            socketPath: socketPathFor(INSTANCE, name),
            emit: (cellName, type, payload, key) => {
              if (cellName !== name) throw new Error(`${cellName} is not this process`);
              return cell.send(type, payload, key);
            },
            ...consoleGuard(),
          });
        } else if (copy === 1) {
          console.log("  · no [serve] block — this cell has no window, only work");
        } else {
          console.log("  · copy 2 and up work the queue only: a page is not throughput");
        }

        // Work the queue until asked to stop. A crash here returns nothing to anybody's hand: the claim's
        // lease expires and another copy — or this one, restarted — picks the message up.
        //
        // The heartbeat is written from INSIDE this loop, never from a timer: a timer would go on
        // insisting the copy was fine while the loop was wedged, which is the exact failure it exists
        // to catch. See cell/src/liveness.ts and `stem-cell supervise`.
        const alive = new Liveness(INSTANCE, `${name}:${copy}`, "cell");
        let running = true;
        const stop = (): void => {
          running = false;
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        while (running) {
          const receipts = await cell.pump(10);
          for (const r of receipts) console.log(`  ${r.status}${r.error ? ` — ${r.error}` : ""} · ${r.runId}`);
          alive.beat(receipts.length);
          if (!receipts.length) await realClock.sleep(2000);
        }
        alive.stop(); // a copy that was asked to leave is not a copy that went quiet
        await window?.close();
        console.log("\n· stopped");
        return 0;
      }

      case "door": {
        // It owns nothing and proxies everything: same addresses as the in-process console, so nothing a
        // person or a page knows changes when cells move out of this process.
        const windows = [];
        const allCells = [];
        for (const n of cellNames) {
          const manifest = loadManifest(join(rootOf(n), "cell.toml"));
          if (manifest.serve) windows.push({ name: n, ...(manifest.ui ? { ui: manifest.ui } : {}) });
          // Every cell, window or not. A worker with no page is the one whose backlog nobody sees.
          allCells.push({ name: n, ...(manifest.max_runs_per_hour !== undefined ? { maxRunsPerHour: manifest.max_runs_per_hour } : {}) });
        }
        const door = await serveDoor({
          instanceRoot: INSTANCE,
          cells: windows,
          allCells,
          // The stores, so /_metrics can answer for the whole organism instead of proxying a dozen
          // partial expositions that a scraper would refuse anyway.
          metrics: { journal: m.journal, clock: m.clock, delivery: m.delivery, budget: m.budget, version: VERSION },
          ...(flag("port") ? { port: Number(flag("port")) } : {}),
          ...(process.env.STEM_CELL_CONSOLE_PASSWORD ? { readPassword: process.env.STEM_CELL_CONSOLE_PASSWORD } : {}),
        });
        // The door beats too. It is a page rather than a worker, but "the door is up" is the first thing
        // anybody wants to know and the only way to know it was to try opening it.
        const doorAlive = new Liveness(INSTANCE, "door", "door");
        const doorBeat = setInterval(() => doorAlive.beat(), 15_000);
        doorBeat.unref?.();
        await new Promise<void>((done) => {
          const stop = (): void => void door.close().then(done, done);
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        clearInterval(doorBeat);
        doorAlive.stop();
        console.log("\n· door closed");
        return 0;
      }

      case "supervise": {
        // A oneshot the minute timer calls. It does not hold a process open, it does not decide whether
        // a release is healthy, and it never starts a copy that is already running — see the difference
        // between `gone` and `silent` in liveness.ts, which is the whole point of the command.
        const beats = readHeartbeats(INSTANCE);
        if (!beats.length) {
          console.log("no heartbeats — nothing long-lived has run in this instance");
          return 0;
        }
        const statuses = judgeCopies(beats, Date.now());
        const restart = process.argv.includes("--restart");
        let trouble = 0;
        for (const s of statuses) {
          const mark = s.state === "alive" ? "✅" : s.state === "gone" ? "💀" : "🥶";
          console.log(`${mark} ${s.id.padEnd(24)} ${s.detail}`);
          if (s.state === "alive") continue;
          trouble++;
          // Visible first, and visible whether or not anything can be done about it: a diagnostic in the
          // journal is what the nurse reads and what the inbox surfaces to a person.
          m.journal.append({
            runId: `supervise:${Date.now()}`,
            cell: s.id.split(":")[0] ?? s.id,
            step: "supervise",
            executor: "code",
            ms: 0,
            outputHash: "",
            status: "needs_human",
            note: `copy ${s.id} is ${s.state}: ${s.detail}`,
          });
          if (!restart || !s.unit) continue;
          if (s.state === "silent") {
            // Starting a second copy of a hung one gives you two, and the hung one still holds its lease.
            console.log(`   ↳ not restarting a SILENT copy automatically: it is still running. \`systemctl --user restart ${s.unit}\` when you have looked.`);
            continue;
          }
          const r = spawnSync("systemctl", ["--user", "restart", s.unit], { encoding: "utf8" });
          console.log(r.status === 0 ? `   ↳ restarted ${s.unit}` : `   ↳ could not restart ${s.unit}: ${(r.stderr || r.error?.message || "no systemd here").trim()}`);
        }
        console.log(`\n${statuses.length - trouble}/${statuses.length} beating`);
        // 3, not 1: a copy that is down is a finding, not a failure of this command. The unit maps it to
        // success so a timer does not spam the log, exactly as `due` already does.
        return trouble ? 3 : 0;
      }

      case "inbox": {
        // TWO different things wait for a person, and this command used to show only the first:
        //   · a STUCK run — a cell could not finish, nobody is named, it closes itself when a later run works;
        //   · a DECISION — somebody must choose from named options, by a date, and it is one person's job.
        // Until today the terminal answered "nothing is waiting" while the page showed five decisions
        // (found 2026-08-19). The store belongs to human-inbox, so this reads the projection the page reads
        // — an artifact on disk — rather than reaching into another cell's business.
        const items = humanInbox(m.journal);
        const decisionsFile = join(INSTANCE, "out", "cells", "human-inbox", "decisions.json");
        type Decision = { id: string; title: string; owner: string; dueAt: string; state: string; options: string[]; askedBy?: string };
        const decisions: Decision[] = existsSync(decisionsFile)
          ? (JSON.parse(readFileSync(decisionsFile, "utf8")) as Decision[]).filter((d) => d.state === "open")
          : [];

        if (!items.length && !decisions.length) {
          console.log("nothing is waiting for a person");
          return 0;
        }
        for (const d of decisions) {
          const left = Date.parse(d.dueAt) - Date.now();
          const when = left > 0 ? `${Math.round(left / 3_600_000)}h left` : `${Math.round(-left / 3_600_000)}h OVERDUE`;
          console.log(`✋ decision · ${d.id}\n   ${d.title}\n   ${d.owner} · ${when} · choose: ${d.options.join(" | ")}${d.askedBy ? ` · asked by ${d.askedBy}` : ""}`);
        }
        for (const i of items) console.log(`🖐 stuck · ${i.cell} · ${i.step} · ${i.ts}\n   ${i.note ?? "(no reason recorded)"}`);
        return 0;
      }

      case "codes": {
        const codes = readCodes(m.journal, { confirmAfter: loadPolicy(ROOT, INSTANCE).confirmAfter });
        if (!codes.length) console.log("no codes standing");
        for (const c of codes) console.log(`${c.state === "confirmed" ? "🔴" : "🟡"} ${c.code} · ${c.cell}/${c.step} ×${c.count} · ${c.freeze.note ?? ""}`);
        return 0;
      }

      case "mcp": {
        // The MCP door on stdio, read-only (cell/src/mcp.ts). One JSON message per line in, one answer per
        // line out. A client registers it as: {"command": "npx", "args": ["tsx", "scripts/stem-cell.ts", "mcp"],
        // "cwd": "<this checkout>", "env": {"STEM_CELL_INSTANCE": "<the instance>"}}.
        const policy = loadPolicy(ROOT, INSTANCE);
        const decisionsFile = join(INSTANCE, "out", "cells", "human-inbox", "decisions.json");
        const deps = {
          journal: m.journal, delivery: m.delivery, budget: m.budget, policy, now: () => Date.now(), version: VERSION,
          registry: registry ?? new OrganismRegistry(join(ROOT, "registry", "cells.toml"), ROOT, INSTANCE),
          isEnabled: (name: string) => {
            const cellRoot = rootOf(name);
            if (!existsSync(cellRoot)) return true;
            return loadLayeredConfig<{ enabled?: boolean }>(ROOT, cellRoot, {}, { cellName: name, instanceRoot: INSTANCE }).enabled !== false;
          },
          decisions: () => (existsSync(decisionsFile)
            ? (JSON.parse(readFileSync(decisionsFile, "utf8")) as { id: string; title: string; owner: string; dueAt: string; state: string; options: string[] }[]).filter((d) => d.state === "open")
            : []),
        };
        const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
        for await (const line of rl) {
          if (!line.trim()) continue;
          let msg: unknown;
          try {
            msg = JSON.parse(line);
          } catch {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
            continue;
          }
          const answer = handleMcp(msg, deps);
          if (answer) process.stdout.write(JSON.stringify(answer) + "\n");
        }
        return 0;
      }

      default:
        console.error(`unknown command "${command}"\n\n${HELP}`);
        return 2;
    }
  } finally {
    m.delivery.close();
    m.budget.close();
  }
}

main().then((code) => process.exit(code), (e) => {
  console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
