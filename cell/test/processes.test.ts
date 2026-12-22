// Cells as separate processes, one per COPY — and the two claims that matter: two copies never do one piece
// of work twice, and a door that owns nothing tells the truth about what is actually running.
//
// The medium was built for this in v2: `medium/src/spool.ts` has carried `PRAGMA busy_timeout` with the
// comment "several copies of a cell share this file (mitosis)" since then, and all three stores are WAL. So
// there is nothing new to write for the work half — which is exactly what these tests are here to check,
// rather than assume.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, MemoryJournal, Spool, fixedClock, type Medium } from "@stem-cell/medium";
import { Cell } from "../src/runtime.js";
import { makeEnvelope } from "../src/envelope.js";
import { serveCellSocket, serveDoor, socketPathFor } from "../src/serve.js";

const WORKER = `
name = "worker"
domain = "demo"
workflow = "work"
consumes = ["task.demo.asked"]
produces = []
concurrency = 1
queue_limit = 20
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "do"
executor = "code"
module = "steps/do.mjs"
`;

const PAGE = `
name = "page"
domain = "demo"
workflow = "look"
consumes = []
produces = []
needs = ["delivery", "journal", "clock"]

[ui]
tab = "Page"
group = "core"

[serve]
routes = [{ path = "/", kind = "render", file = "page.html" }]

[[steps]]
name = "draw"
executor = "code"
module = "steps/draw.mjs"
`;

function fixture(): { root: string; medium: Medium; write: (name: string, toml: string, files: Record<string, string>) => string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "sc3-proc-"));
  const clock = fixedClock();
  // a REAL spool, not the in-memory one: the point is that two processes share a file
  const medium: Medium = {
    delivery: new Spool(join(root, "out", "bus.sqlite"), { clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
  };
  return {
    root,
    medium,
    write(name, toml, files) {
      const dir = join(root, "genome", name);
      mkdirSync(join(dir, "steps"), { recursive: true });
      writeFileSync(join(dir, "cell.toml"), toml);
      writeFileSync(join(dir, "config.json"), "{}");
      for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body);
      return dir;
    },
    cleanup() {
      medium.delivery.close();
      medium.budget.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("two copies of one cell share the spool and never do one message twice", async () => {
  const f = fixture();
  const dir = f.write("worker", WORKER, {
    "steps/do.mjs": `import { appendFileSync } from "node:fs";\nexport default async (ctx) => { appendFileSync(ctx.paths.cellOut + "/done.log", ctx.runId + "\\n"); return { output: {} }; };\n`,
  });
  // two copies: two Cell instances over one medium, which is what two processes are from the spool's side
  const one = await Cell.open({ cellRoot: dir, orgRoot: f.root, instanceRoot: f.root, medium: f.medium });
  const two = await Cell.open({ cellRoot: dir, orgRoot: f.root, instanceRoot: f.root, medium: f.medium });

  // Five pieces of work, both copies pumping as hard as they can. Built with makeEnvelope rather than by
  // hand: the first version of this test wrote the metadata keys itself, got them wrong, and every message
  // came out with the same run id — which looked exactly like the bug it was meant to catch.
  for (let i = 0; i < 5; i++) {
    const env = makeEnvelope({ type: "task.demo.asked", payload: { i }, source: "test", idempotencyKey: `job:${i}`, now: () => f.medium.clock.now() });
    f.medium.delivery.enqueue("worker", { idemKey: `job:${i}`, type: "task.demo.asked", body: JSON.stringify(env) });
  }
  const [a, b] = await Promise.all([one.pump(10), two.pump(10)]);

  const handled = [...a, ...b];
  assert.equal(handled.length, 5, "five messages, five runs — the lease is what makes that true");
  assert.equal(new Set(handled.map((r) => r.runId)).size, 5, "and no message was handled twice");
  assert.equal(f.medium.delivery.depth("worker"), 0, "nothing is left owed");
  f.cleanup();
});

test("a claim a dead copy never finished comes back when its lease expires", async () => {
  const f = fixture();
  const dir = f.write("worker", WORKER, { "steps/do.mjs": "export default async () => ({ output: {} });\n" });
  f.medium.delivery.enqueue("worker", { idemKey: "job:1", type: "task.demo.asked", body: "{}" });

  // a copy claims it and then the process dies: nothing completes it, nothing fails it
  const claimed = f.medium.delivery.claimNext("worker");
  assert.ok(claimed);
  assert.equal(f.medium.delivery.claimNext("worker"), undefined, "while the lease holds, no other copy touches it");

  (f.medium.clock as ReturnType<typeof fixedClock>).advance(10 * 60_000);
  assert.ok(f.medium.delivery.claimNext("worker"), "once the lease expires another copy picks it up");
  // this is why a crashed copy needs no cleanup of its own, and why restarting one is safe
  await Cell.open({ cellRoot: dir, orgRoot: f.root, instanceRoot: f.root, medium: f.medium });
  f.cleanup();
});

test("a window on a socket is reachable through the door, and only by this user", async () => {
  const f = fixture();
  const dir = f.write("page", PAGE, {
    "steps/draw.mjs": `import { mkdirSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nexport default async (ctx) => { mkdirSync(ctx.paths.cellOut, { recursive: true }); const p = join(ctx.paths.cellOut, "page.html"); writeFileSync(p, "<h1>from a process</h1>"); return { output: {}, evidence: [p] }; };\n`,
  });
  const cell = await Cell.open({ cellRoot: dir, orgRoot: f.root, instanceRoot: f.root, medium: f.medium });
  const socketPath = socketPathFor(f.root, "page");
  const window = await serveCellSocket(cell, { journal: f.medium.journal, clock: f.medium.clock, delivery: f.medium.delivery, socketPath, snapshot: false, log: () => {} });
  const door = await serveDoor({ instanceRoot: f.root, cells: [{ name: "page", ui: { tab: "Page", group: "core" } }, { name: "absent" }], port: 0, log: () => {} });
  const url = `http://127.0.0.1:${door.port}`;
  try {
    // 0600: a socket is strictly more private than the loopback port it replaces
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);

    const page = await fetch(`${url}/cell/page/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /from a process/, "the cell's own handler answered — the door only forwarded");

    // the honest answer to "which cells are up", which nothing could give before a cell could be a process
    const cells = (await (await fetch(`${url}/_cells`)).json()) as { cells: { name: string }[]; missing: string[]; nav: { url: string }[] };
    assert.deepEqual(cells.cells.map((c) => c.name), ["page"]);
    assert.deepEqual(cells.missing, ["absent"], "a cell that is not running is named, not hidden");
    assert.deepEqual(cells.nav.map((n) => n.url), ["/cell/page/"], "and the nav is what is REACHABLE, as before");

    // a cell nobody started is a 404, not a 500 and not an empty page
    assert.equal((await fetch(`${url}/cell/absent/`)).status, 404);
    // and / goes to the first tab that is actually up
    assert.equal((await fetch(`${url}/`, { redirect: "manual" })).headers.get("location"), "/cell/page/");
  } finally {
    await door.close();
    await window.close();
    f.cleanup();
  }
  assert.equal(existsSync(socketPath), false, "a stopped window leaves no socket behind for the next start to trip over");
});

test("a socket that exists but answers nothing is a 502 that says so", async () => {
  const f = fixture();
  const socketPath = socketPathFor(f.root, "ghost");
  mkdirSync(join(f.root, "out", "sockets"), { recursive: true });
  writeFileSync(socketPath, ""); // a file left behind by a killed process — present, and not a socket
  const door = await serveDoor({ instanceRoot: f.root, cells: [{ name: "ghost", ui: { tab: "Ghost" } }], port: 0, log: () => {} });
  try {
    const res = await fetch(`http://127.0.0.1:${door.port}/cell/ghost/`);
    assert.equal(res.status, 502);
    assert.match(await res.text(), /has a socket but is not answering/, "a generic 500 would send somebody to the wrong log");
  } finally {
    await door.close();
    f.cleanup();
  }
});

test("with a console password every page asks for it — a browser's Basic dialog or a Bearer header — and /_health stays open", async () => {
  const f = fixture();
  const door = await serveDoor({ instanceRoot: f.root, cells: [], port: 0, log: () => {}, readPassword: "s3cret-for-test" });
  const url = `http://127.0.0.1:${door.port}`;
  try {
    const bare = await fetch(`${url}/_cells`);
    assert.equal(bare.status, 401);
    assert.match(bare.headers.get("www-authenticate") ?? "", /Basic/, "a browser shows its own dialog");
    assert.equal((await fetch(`${url}/_cells`, { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(`${url}/_cells`, { headers: { authorization: "Bearer s3cret-for-test" } })).status, 200);
    const basic = Buffer.from("anyone:s3cret-for-test").toString("base64");
    assert.equal((await fetch(`${url}/_cells`, { headers: { authorization: `Basic ${basic}` } })).status, 200);
    assert.notEqual((await fetch(`${url}/_health`)).status, 401, "a supervisor can still ask whether it is alive");
  } finally {
    await door.close();
    f.cleanup();
  }
});

test("closing a page hangs up inside the cell too", async () => {
  const f = fixture();
  const dir = f.write("worker", `${WORKER}\n[serve]\nsse = true\nroutes = [{ path = "/", kind = "artifact", file = "x.html" }]\n`, { "steps/do.mjs": "export default async () => ({ output: {} });\n" });
  const cell = await Cell.open({ cellRoot: dir, orgRoot: f.root, instanceRoot: f.root, medium: f.medium });
  const quiet = { log: () => {} };
  const socket = await serveCellSocket(cell, { journal: f.medium.journal, clock: f.medium.clock, snapshot: false, socketPath: socketPathFor(f.root, "worker"), ...quiet });
  const door = await serveDoor({ instanceRoot: f.root, cells: [{ name: "worker" }], port: 0, ...quiet });
  const listening = socket.mounts[0]!.clients;

  const page = new AbortController();
  await fetch(`http://127.0.0.1:${door.port}/cell/worker/events`, { signal: page.signal });
  assert.equal(listening.size, 1);
  page.abort();
  for (let i = 0; i < 100 && listening.size; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(listening.size, 0);
  await door.close();
  await socket.close();
  f.cleanup();
});
