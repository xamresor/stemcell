// `stem-cell up`, for real: both processes start, take up new settings when told to, and end together.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });

async function until<T>(what: string, ask: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const got = await ask();
    if (got !== undefined) return got;
  }
  throw new Error(`never happened: ${what}`);
}

test("one command brings up the pages and the queue, a reload gives them the new settings, and a stop ends both", async (t) => {
  const instance = mkdtempSync(join(tmpdir(), "sc-up-"));
  t.after(() => rmSync(instance, { recursive: true, force: true }));
  mkdirSync(join(instance, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(instance, "out", "config", "organism.json"), JSON.stringify({ enabled: false }));
  writeFileSync(join(instance, "out", "config", "cells", "dashboard.json"), JSON.stringify({ enabled: true }));
  const env = join(instance, ".env");
  writeFileSync(env, "STEM_CELL_CONSOLE_PASSWORD=first\n");
  const port = await freePort();
  const { STEM_CELL_CONSOLE_PASSWORD: _p, NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  const up = spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), "up", "--port", String(port)], { cwd: ROOT, detached: true, env: { ...rest, STEM_CELL_INSTANCE: instance } });
  t.after(() => {
    // what it started is in its group, and goes with it when a check above failed
    if (up.exitCode === null) process.kill(-up.pid!, "SIGKILL");
  });
  let said = "";
  up.stdout.on("data", (d) => (said += d));
  up.stderr.on("data", (d) => (said += d));
  const gone = new Promise<number | null>((done) => up.once("exit", done));

  const answer = async (password: string): Promise<number | undefined> =>
    fetch(`http://127.0.0.1:${port}/_cells`, { headers: { authorization: `Basic ${Buffer.from(`me:${password}`).toString("base64")}` } }).then((r) => r.status, () => undefined);
  assert.equal(await until("the pages answer", () => answer("first")), 200);
  await until("the queue is watched", async () => (said.includes("the queue is watched") ? true : undefined));

  writeFileSync(env, "STEM_CELL_CONSOLE_PASSWORD=second\n");
  writeFileSync(join(instance, "out", "reload-wanted"), "");
  utimesSync(join(instance, "out", "reload-wanted"), new Date(), new Date());
  await until("the new password works", async () => ((await answer("second")) === 200 ? true : undefined));
  assert.equal(await answer("first"), 401);

  up.kill("SIGTERM");
  assert.equal(await gone, 0, said);
  assert.equal(await answer("second"), undefined, "nobody is left behind");
});
