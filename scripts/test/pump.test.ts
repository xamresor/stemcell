// The queue of an installed machine, worked by real processes (2026-12-23): one process looks, and every worker that has
// something to do gets a process of its own, in the jail where the machine wants one.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Spool } from "@stem-cell/medium";
import { makeEnvelope } from "../../cell/src/envelope.js";
import { readHeartbeats } from "../../cell/src/liveness.js";
import { canJail } from "../../cell/src/sandbox.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const jailWorks = canJail();

const until = async (what: string, seen: () => boolean, ms = 30_000): Promise<void> => {
  for (const end = Date.now() + ms; !seen(); ) {
    assert.ok(Date.now() < end, `not seen in ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

function machine(t: { after(fn: () => void): void }, workers: Record<string, string>, organism: unknown = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pump-"));
  const started: ChildProcess[] = [];
  t.after(() => {
    for (const p of started) p.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify(organism));
  for (const [name, body] of Object.entries(workers)) {
    const own = join(dir, "genome", name);
    mkdirSync(join(own, "steps"), { recursive: true });
    writeFileSync(join(own, "config.json"), "{}");
    writeFileSync(join(own, "cell.toml"), `name = "${name}"\ndomain = "demo"\nworkflow = "${name}"\nconsumes = ["task.demo.${name}"]\nproduces = []\nqueue_limit = 50\nmax_runs_per_hour = 100\nneeds = ["delivery", "journal", "clock"]\n\n[health]\nenv = ["${name.toUpperCase()}_KEY"]\n\n[[steps]]\nname = "do"\nexecutor = "code"\nmodule = "steps/do.mjs"\n`);
    writeFileSync(join(own, "steps", "do.mjs"), `import { appendFileSync, readFileSync, readdirSync } from "node:fs";\nconst say = (ctx, line) => appendFileSync(ctx.paths.cellOut + "/log", line + "\\n");\nconst wait = (ms) => new Promise((r) => setTimeout(r, ms));\nexport default async (ctx) => { ${body}; return { output: 1 }; };`);
  }
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  const env = { ...rest, STEM_CELL_INSTANCE: dir, QUICK_KEY: "for-quick", SLOW_KEY: "for-slow", STEM_CELL_CONSOLE_PASSWORD: "for-the-door" };
  return {
    dir,
    put(name: string, key: string): void {
      const bus = new Spool(join(dir, "out", "bus.sqlite"));
      const e = makeEnvelope({ type: `task.demo.${name}`, payload: { key }, source: "test", idempotencyKey: key });
      bus.enqueue(name, { idemKey: key, type: `task.demo.${name}`, body: JSON.stringify(e) });
      bus.close();
    },
    waiting(name: string): number {
      const bus = new Spool(join(dir, "out", "bus.sqlite"));
      const n = bus.depth(name);
      bus.close();
      return n;
    },
    log: (name: string): string[] => {
      const at = join(dir, "out", "cells", name, "log");
      return existsSync(at) ? readFileSync(at, "utf8").trim().split("\n") : [];
    },
    start(args: string[], root = ROOT) {
      const child = spawn(process.execPath, ["--import", "tsx", join(root, "scripts", "stem-cell.ts"), ...args], { cwd: root, env });
      started.push(child);
      let out = "";
      for (const s of [child.stdout, child.stderr]) s.on("data", (d: Buffer) => (out += d.toString()));
      return { child, said: () => out, over: new Promise<number | null>((done) => child.once("exit", (code) => done(code))) };
    },
  };
}

const QUICK = `say(ctx, ctx.input.key + " " + process.pid + " " + (process.env.QUICK_KEY ?? "-") + " " + (process.env.SLOW_KEY ?? "-") + " " + (process.env.STEM_CELL_CONSOLE_PASSWORD ?? "-"))`;

test("workers run beside each other, each in its own process with its own secret, and a stop lets them finish", async (t) => {
  const m = machine(t, { quick: QUICK, slow: `say(ctx, "began"); await wait(3000); say(ctx, "ended")` });
  m.put("slow", "s1");
  const pump = m.start(["pump", "--stay"]);
  await until("the slow one at work", () => m.log("slow").length === 1);
  m.put("quick", "q1");
  await until("the quick one served meanwhile", () => m.log("quick").length === 1);
  const [key, pid, own, foreign, door] = m.log("quick")[0]!.split(" ");
  assert.deepEqual([key, own, foreign, door], ["q1", "for-quick", "-", "-"]);
  assert.notEqual(Number(pid), pump.child.pid);
  assert.deepEqual(readHeartbeats(m.dir).map((b) => [b.id, b.role]), [["pump", "pump"]]);
  pump.child.kill("SIGTERM");
  assert.equal(await pump.over, 0, pump.said());
  assert.deepEqual(m.log("slow"), ["began", "ended"]);
  assert.equal(m.waiting("slow"), 0);
  assert.deepEqual(readHeartbeats(m.dir), []);
});

test("a worker that stays in memory answers at once, and nobody starts it a second time", async (t) => {
  const stamp = `appendFileSync(ctx.paths.cellOut + "/log", ctx.input.key + " " + process.pid + " " + Date.now() + "\\n")`;
  const m = machine(t, { quick: stamp });
  const pump = m.start(["pump", "--stay"]);
  const own = m.start(["cell", "quick"]);
  await until("both alive", () => readHeartbeats(m.dir).length === 2);
  const waits: number[] = [];
  for (const key of ["q1", "q2", "q3", "q4", "q5"]) {
    const put = Date.now();
    m.put("quick", key);
    await until(key, () => m.log("quick").some((l) => l.startsWith(`${key} `)));
    const [, pid, at] = m.log("quick").at(-1)!.split(" ");
    assert.equal(Number(pid), own.child.pid, "the one in memory took it");
    waits.push(Number(at) - put);
  }
  assert.ok(waits.sort((a, b) => a - b)[2]! < 200, `half of them within 200 ms, and it was ${waits.join(", ")}`);
  own.child.kill("SIGTERM");
  assert.equal(await own.over, 0, own.said());
  m.put("quick", "alone");
  await until("the pump takes over when it is gone", () => m.log("quick").some((l) => l.startsWith("alone ")));
  pump.child.kill("SIGTERM");
  assert.equal(await pump.over, 0, pump.said());
});

test("one that watches a place outside is kept in memory, and is started anew when its settings change or its process dies", async (t) => {
  const m = machine(t, { quick: QUICK });
  const own = join(m.dir, "genome", "quick");
  const manifest = readFileSync(join(own, "cell.toml"), "utf8").replace("produces = []", 'produces = ["task.demo.seen"]').replace("[[steps]]", '[watch]\nmodule = "steps/look.mjs"\n\n[[steps]]');
  writeFileSync(join(own, "cell.toml"), manifest);
  writeFileSync(join(own, "steps", "look.mjs"), `import { appendFileSync } from "node:fs";
export default async ({ config, paths, state, signal }) => {
  appendFileSync(paths.cellOut + "/log", ["look", config.word ?? "-", process.pid, process.env.STEM_CELL_CONSOLE_PASSWORD ?? "-"].join(" ") + "\\n");
  await new Promise((_, stop) => signal.addEventListener("abort", () => stop(signal.reason)));
  return { emit: [], state };
};\n`);
  const pump = m.start(["pump", "--stay"]);
  const last = () => m.log("quick").at(-1)!.split(" ");
  const settings = (what: object): void => {
    writeFileSync(join(m.dir, "out", "config", "cells", "quick.json"), JSON.stringify(what));
    utimesSync(join(m.dir, "out", "bus.sqlite.bell"), new Date(), new Date()); // it would see it within ten seconds by itself
  };
  await until("the first look", () => m.log("quick").length === 1);
  assert.equal(last()[3], "-", "it opens no page, so it gets no key to the door");
  settings({ word: "new" });
  await until("a look with the new settings", () => last()[1] === "new");
  process.kill(Number(last()[2]), "SIGTERM");
  await until("it is back", () => m.log("quick").length === 3);
  settings({ enabled: false });
  await until("switched off, it leaves", () => !readHeartbeats(m.dir).some((b) => b.role === "cell"));
  pump.child.kill("SIGTERM");
  assert.equal(await pump.over, 0, pump.said());
  assert.equal(m.log("quick").length, 3);
});

test("one that breaks its process rests, one that is switched off keeps its message, and the rest go on", async (t) => {
  const m = machine(t, { quick: QUICK, bad: `say(ctx, "try"); process.kill(process.pid, "SIGKILL")`, off: QUICK });
  writeFileSync(join(m.dir, "out", "config", "cells", "off.json"), '{"enabled": false}');
  for (const name of ["bad", "off"]) m.put(name, "1");
  const pump = m.start(["pump", "--stay"]);
  await until("the broken process", () => /✗ bad: its process ended with \d+; next try in a minute/.test(pump.said()));
  m.put("quick", "q1");
  await until("the healthy one", () => m.log("quick").length === 1);
  await until("the message of the one that is off, put back", () => m.waiting("off") === 1);
  assert.deepEqual([m.log("bad"), m.log("off")], [["try"], []]);
  pump.child.kill("SIGTERM");
  assert.equal(await pump.over, 0, pump.said());
});

test("it ends by itself when another release is live, so that systemd starts the new one", async (t) => {
  const m = machine(t, { quick: QUICK });
  const target = join(m.dir, "target");
  for (const r of ["1", "2"]) {
    mkdirSync(join(target, "releases", r), { recursive: true });
    for (const part of ["scripts", "cell", "medium", "genome", "config", "contracts", "registry", "node_modules", "package.json", "tsconfig.base.json", "tsconfig.json"]) if (existsSync(join(ROOT, part))) symlinkSync(join(ROOT, part), join(target, "releases", r, part));
  }
  symlinkSync("releases/1", join(target, "current"));
  // the code must stay at its place in the release: node would follow the links to this checkout
  const pump = spawn(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main", "--import", "tsx", join(target, "releases", "1", "scripts", "stem-cell.ts"), "pump", "--stay"], { cwd: ROOT, env: { ...process.env, STEM_CELL_INSTANCE: m.dir } });
  t.after(() => pump.kill("SIGKILL"));
  let out = "";
  for (const s of [pump.stdout, pump.stderr]) s.on("data", (d: Buffer) => (out += d.toString()));
  const over = new Promise((done) => pump.once("exit", done));
  await until("it looks", () => readHeartbeats(m.dir).length === 1);
  symlinkSync("releases/2", join(target, "next"));
  renameSync(join(target, "next"), join(target, "current"));
  assert.equal(await over, 0, out);
  assert.match(out, /another release is live/);
});

test("in the jail a worker sees its own folder, and neither home nor the secrets of the machine", { skip: !jailWorks && "bubblewrap is not usable here" }, async (t) => {
  const look = (path: string) => `(() => { try { return String(readFileSync(${JSON.stringify(path)})).length } catch (e) { return e.code } })()`;
  const m = machine(t, { quick: `say(ctx, JSON.stringify({ home: readdirSync(${JSON.stringify(homedir())}).length, env: ${look("ENV")}, key: process.env.QUICK_KEY, slow: process.env.SLOW_KEY ?? "-" }))`, slow: "" }, { sandbox: { mode: "bwrap" } });
  const step = join(m.dir, "genome", "quick", "steps", "do.mjs");
  writeFileSync(step, readFileSync(step, "utf8").replace('"ENV"', JSON.stringify(join(m.dir, ".env"))));
  writeFileSync(join(m.dir, ".env"), "SLOW_KEY=for-slow\n");
  m.put("quick", "q1");
  const once = m.start(["pump"]);
  assert.equal(await once.over, 0, once.said());
  const seen = JSON.parse(m.log("quick")[0]!) as { home: number; env: unknown; key: string; slow: string };
  assert.ok(seen.home <= 2, "home is empty but for the node that runs this and the checkout");
  assert.deepEqual([seen.env, seen.key, seen.slow], ["EACCES", "for-quick", "-"]);
  const byHand = m.start(["run", "quick", "--json", '{"key":"k"}']);
  assert.equal(await byHand.over, 0, byHand.said());
  assert.equal(m.log("quick").length, 2);
});
