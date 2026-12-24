// A watcher: only what is new becomes a message, nothing is lost and nothing comes twice (2026-12-24).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, MemoryDelivery, MemoryJournal, loadJson, realClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, Watch, parseManifest, type LookFn } from "../src/index.js";

const TOML = (watch: string, produces = '["task.demo.seen"]') => `name = "eyes"\ndomain = "demo"\nworkflow = "eyes"\nconsumes = []\nproduces = ${produces}\nneeds = ["delivery", "journal", "clock"]\n${watch}\n[[steps]]\nname = "do"\nexecutor = "code"\nmodule = "steps/do.mjs"\n`;
const card = (name: string, consumes: string[], produces: string[]) => ({ name, domain: "demo", workflow: name, consumes, produces, cell_contract_version: 1 });

async function place(t: { after(fn: () => void): void }, look: LookFn, clock = realClock) {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  const cellRoot = join(dir, "genome", "eyes");
  mkdirSync(join(cellRoot, "steps"), { recursive: true });
  writeFileSync(join(cellRoot, "cell.toml"), TOML('[watch]\nmodule = "steps/look.mjs"\nevery_seconds = 0.01'));
  writeFileSync(join(cellRoot, "config.json"), "{}");
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(dir, "budget.sqlite"), { limitUsd: 1, clock }), clock };
  t.after(() => (medium.budget.close(), rmSync(dir, { recursive: true, force: true })));
  const registry = new StaticRegistry([card("eyes", [], ["task.demo.seen"]), card("reader", ["task.demo.seen"], [])]);
  const cell = await Cell.open({ cellRoot, orgRoot: dir, instanceRoot: dir, medium, registry, grants: [] });
  const cursor = () => loadJson<unknown>(join(cell.paths.cellOut, "cursor.json"), undefined);
  return { cell, medium, cursor, watch: new Watch(cell, medium, look), said: () => medium.journal.read({ cell: "eyes" }).map((e) => [e.status, e.note]) };
}
const seen = (n: number) => ({ type: "task.demo.seen", payload: { n }, idempotency_key: `n${n}` });

test("what is new gets into the queue, the place it has got to is kept, and nothing new leaves no trace", async (t) => {
  const starts: unknown[] = [];
  const p = await place(t, ({ state }) => {
    starts.push(state.at);
    return Promise.resolve(state.at === 2 ? { emit: [], state } : { emit: [seen(1), seen(2)], state: { at: 2 } });
  });
  assert.deepEqual((await p.watch.turn()).sent.map((s) => s.delivered), [["reader"], ["reader"]]);
  assert.deepEqual(p.cursor(), { at: 2 });
  await p.watch.turn();
  assert.deepEqual(starts, [undefined, 2]);
  assert.equal(p.medium.delivery.depth("reader"), 2);
  assert.deepEqual(p.said(), [["ok", "2 new"]]);
});

test("one that dies before it has written down where it is brings the same again, and it is one message", async (t) => {
  const p = await place(t, () => Promise.resolve({ emit: [seen(1), { ...seen(2), type: "task.demo.undeclared" }], state: { at: 2 } }));
  await assert.rejects(p.watch.turn(), /does not produce/);
  assert.equal(p.cursor(), undefined);
  await assert.rejects(p.watch.turn(), /does not produce/);
  assert.equal(p.medium.delivery.depth("reader"), 1);
});

test("a place that does not answer is asked again, a person hears of it once, and a stop ends a look that holds the line", async (t) => {
  let now = Date.parse("2026-12-24T10:00:00Z");
  let looks = 0;
  const stop = new AbortController();
  const p = await place(t, () => {
    looks++;
    now += 6 * 60_000;
    if (looks < 3) return Promise.reject(new Error("no route"));
    if (looks === 3) return Promise.resolve({ emit: [seen(1)], state: { at: 1 } });
    setTimeout(() => stop.abort(), 20);
    return new Promise(() => {}); // it does not listen to its signal at all
  }, { ...realClock, now: () => now });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const over = p.watch.stay(stop.signal);
  for (let i = 0; i < 400 && looks < 4; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(100);
  }
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(100);
  }
  await over;
  assert.equal(looks, 4);
  assert.deepEqual(p.said(), [["needs_human", "it has not answered for 5 minutes: no route"], ["ok", "1 new"], ["ok", "it answers again"]]);
});

test("while the queue is stopped for a copy it does not look", async (t) => {
  let looks = 0;
  const p = await place(t, () => (looks++, Promise.resolve({ emit: [], state: {} })));
  Object.assign(p.medium.delivery, { paused: () => "a copy is being made" });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 60);
  await p.watch.stay(stop.signal);
  assert.equal(looks, 0);
});

test("a manifest says which file looks, and what it sees must have somewhere to go", () => {
  assert.equal(parseManifest(TOML('[watch]\nmodule = "steps/look.mjs"')).watch!.module, "steps/look.mjs");
  assert.throws(() => parseManifest(TOML("[watch]\nevery_seconds = 0")), /watch\.module.*\n.*watch\.every_seconds/);
  assert.throws(() => parseManifest(TOML('[watch]\nmodule = "a.mjs"', "[]")), /would reach nobody/);
});
