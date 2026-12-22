// Processes that stay: the doors, one worker on its own, and the look at who is still alive.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realClock, type Medium } from "@stem-cell/medium";
import { ownGenomeDir } from "../../cell/src/genomes.js";
import { Liveness, judgeCopies, readHeartbeats } from "../../cell/src/liveness.js";
import { loadManifest } from "../../cell/src/manifest.js";
import type { Cell } from "../../cell/src/runtime.js";
import { bwrapArgs, dropForeignSecrets, loadSandboxPolicy, type SandboxPolicy } from "../../cell/src/sandbox.js";
import { serveCellSocket, serveConsole, serveDoor, socketPathFor } from "../../cell/src/serve.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, VERSION, cellNames, consoleGuard, open, rootOf } from "./context.js";

const untilStopped = (): Promise<void> =>
  new Promise((done) => {
    process.once("SIGINT", () => done());
    process.once("SIGTERM", () => done());
  });

const portOf = (args: Args): { port?: number } => {
  const port = args.number("port");
  return port === undefined ? {} : { port };
};

export async function windows(m: Medium, args: Args, only: boolean): Promise<number> {
  const interval = args.number("interval");
  // One door for the organism. `serve <cell>` is the same code path with one cell mounted — a
  // second implementation would be a second thing to keep in sync, and this one is not worth it.
  let names: string[];
  if (only) {
    const name = args.names[0];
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
    ...portOf(args),
    ...(interval !== undefined ? { watchSeconds: interval } : {}),
    ...(args.has("no-snapshot") ? { snapshot: false } : {}),
  });
  // Resident until Ctrl-C. The ports close in main()'s finally, after this resolves — a window
  // that leaves a SQLite lock behind is what makes the next start mysterious.
  await untilStopped();
  await serving.close();
  console.log("\n· window closed");
  return 0;
}

/**
 * The jail (cell/src/sandbox.ts). Under `sandbox.mode = "bwrap"` this process starts itself again
 * inside bubblewrap and only relays signals; the copy inside does the work. Fail CLOSED: a deployment
 * that asked for a jail and has no bubblewrap gets no cell, not an unjailed one.
 */
async function runInJail(cell: Cell, copy: number, sandbox: SandboxPolicy): Promise<number> {
  const name = cell.manifest.name;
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

export async function worker(m: Medium, args: Args): Promise<number> {
  // One cell, one process, one copy. Copies exist for WORK — parallelism is mitosis, which is why
  // `concurrency` is 1 in every manifest — and a page is not throughput, so only copy 1 serves a
  // window. Two copies drawing one page into a shared cellOut could tear the file.
  const spec = args.names[0] ?? "";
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

  const sandbox = loadSandboxPolicy(ROOT, INSTANCE);
  if (sandbox.mode === "bwrap" && process.env.STEM_CELL_SANDBOXED !== "1") return runInJail(cell, copy, sandbox);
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
    const receipts = await cell.pump(10, { onClaim: () => alive.busy() });
    for (const r of receipts) console.log(`  ${r.status}${r.error ? ` — ${r.error}` : ""} · ${r.runId}`);
    const done = receipts.filter((r) => !r.deferred).length;
    alive.beat(done);
    // Put back for later is a reason to pause: the limit that stopped one message stops the next one too.
    if (done < receipts.length || !receipts.length) await realClock.sleep(2000);
  }
  alive.stop(); // a copy that was asked to leave is not a copy that went quiet
  await window?.close();
  console.log("\n· stopped");
  return 0;
}

export async function door(m: Medium, args: Args): Promise<number> {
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
    ...portOf(args),
    ...(process.env.STEM_CELL_CONSOLE_PASSWORD ? { readPassword: process.env.STEM_CELL_CONSOLE_PASSWORD } : {}),
  });
  // The door beats too. It is a page rather than a worker, but "the door is up" is the first thing
  // anybody wants to know and the only way to know it was to try opening it.
  const doorAlive = new Liveness(INSTANCE, "door", "door");
  const doorBeat = setInterval(() => doorAlive.beat(), 15_000);
  doorBeat.unref();
  await untilStopped();
  await door.close();
  clearInterval(doorBeat);
  doorAlive.stop();
  console.log("\n· door closed");
  return 0;
}

export function supervise(m: Medium, args: Args): number {
  // A oneshot the minute timer calls. It does not hold a process open, it does not decide whether
  // a release is healthy, and it never starts a copy that is already running — see the difference
  // between `gone` and `silent` in liveness.ts, which is the whole point of the command.
  const beats = readHeartbeats(INSTANCE);
  if (!beats.length) {
    console.log("no heartbeats — nothing long-lived has run in this instance");
    return 0;
  }
  const statuses = judgeCopies(beats, Date.now());
  const restart = args.has("restart");
  let trouble = 0;
  // One silent copy is one thing for a person to look at. The timer asks every minute, and a line each time
  // was 1440 of them a day, which nothing ever closed (found 2026-12-22).
  const task = (id: string): string => `supervise:${id.replace(":", "#")}`;
  const standing = (id: string): boolean =>
    m.journal.read({ cell: id.split(":")[0] ?? id, step: "supervise" }).findLast((e) => e.runId.startsWith(`${task(id)}:`))?.status === "needs_human";
  const note = (id: string, status: "ok" | "needs_human", text: string): void =>
    m.journal.append({ runId: `${task(id)}:${Date.now()}`, cell: id.split(":")[0] ?? id, step: "supervise", executor: "code", ms: 0, outputHash: "", status, note: text });
  for (const s of statuses) {
    const mark = s.state === "alive" ? "✅" : s.state === "gone" ? "💀" : "🥶";
    console.log(`${mark} ${s.id.padEnd(24)} ${s.detail}`);
    if (s.state === "alive") {
      if (standing(s.id)) note(s.id, "ok", `copy ${s.id} is back`);
      continue;
    }
    trouble++;
    // Visible first, and visible whether or not anything can be done about it: a diagnostic in the
    // journal is what the nurse reads and what the inbox surfaces to a person.
    if (!standing(s.id)) note(s.id, "needs_human", `copy ${s.id} is ${s.state}: ${s.detail}`);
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
