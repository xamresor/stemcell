// The cell that is a manifest and nothing else. There is no module to unit-test here, so the whole
// suite is about the declaration and about what layer 2 does with it.
//
// What is deliberately NOT tested here: that prune leaves pending, processing and dead rows alone. That
// is the delivery port's contract and both implementations are held to it in the medium's own suite. A
// cartridge re-asserting the port's promises is a cartridge that will disagree with it one day.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, parseManifest } from "@stem-cell/cell";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DAY = 24 * 60 * 60 * 1000;

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-janitor-"));
  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  return {
    root,
    clock,
    medium: {
      delivery: new MemoryDelivery({ clock }),
      journal: new MemoryJournal(clock),
      budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
      clock,
    },
  };
};

/** Settled work of a given age: enqueued, claimed, completed, and then time passed. */
function settle(delivery, clock, key, ageDays) {
  const started = clock.now();
  delivery.enqueue("victim", { idemKey: key, type: "task.x", body: "{}" });
  const claimed = delivery.claimNext("victim");
  delivery.complete(claimed.seq);
  delivery.recordOutput("victim", { idemKey: `${key}:out`, type: "task.x", body: "{}" });
  clock.advance(ageDays * DAY);
  return started;
}

test("the manifest declares housekeeping and nothing else — no code, no effects, no money", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.equal(m.steps.length, 1);
  assert.equal(m.steps[0].executor, "maintain");
  assert.equal(m.steps[0].action, "delivery.prune");
  assert.equal(m.steps[0].retention_days, 14);
  assert.equal(m.steps[0].module, undefined, "a maintain step has no module — the operation is the medium's");
  assert.deepEqual(m.effects, [], "forgetting settled history touches nothing outside the medium");
  assert.ok(!m.needs.includes("model"), "nothing here can spend");
  assert.deepEqual(m.consumes, ["task.ops.retention_due"]);
  assert.deepEqual(m.produces, ["task.ops.spool_pruned"]);
});

test("a tick forgets settled history past the retention and reports what it forgot", async () => {
  const f = fixture();
  settle(f.medium.delivery, f.clock, "old", 20); // older than 14 days
  settle(f.medium.delivery, f.clock, "recent", 1); // inside the window
  f.medium.delivery.enqueue("victim", { idemKey: "waiting", type: "task.x", body: "{}" }); // never settled

  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: join(CELL_ROOT, "..", ".."), instanceRoot: f.root, medium: f.medium });
  const receipt = await cell.invoke({}, { idempotencyKey: "tick:2026-08-21" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.steps.length, 1);
  assert.equal(receipt.steps[0].executor, "maintain");
  assert.equal(receipt.costUsd, 0);
  assert.ok(receipt.recordPath, "a deletion leaves no artifact, so the record IS the trace");
  const record = readFileSync(receipt.recordPath, "utf8");
  assert.match(record, /outcome: ok/);

  // one produced type, so layer 2 emits it with the counts — no cell code involved
  assert.equal(receipt.emitted.length, 1);
  assert.equal(f.medium.delivery.depth("victim"), 1, "the message nobody has finished is still owed");

  // What was actually forgotten, checked through the port rather than through the cell's own report:
  // a pruned row takes its idempotency key with it. That is the real cost of a short retention — the
  // wire stops remembering that this exact message was already applied.
  assert.equal(f.medium.delivery.isDuplicate("victim", "old"), false, "the settled row past the window is gone, key and all");
  assert.equal(f.medium.delivery.isDuplicate("victim", "recent"), true, "and the one inside the window is untouched");

  f.medium.budget.close();
  rmSync(f.root, { recursive: true, force: true });
});

test("the target's config has the last word about how much history to keep", async () => {
  const f = fixture();
  settle(f.medium.delivery, f.clock, "old", 20);

  // 90 days here: the same twenty-day-old row is now well inside the window, and nothing is forgotten
  mkdirSync(join(f.root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(f.root, "out", "config", "cells", "spool-janitor.json"), JSON.stringify({ retentionDays: 90 }));

  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: join(CELL_ROOT, "..", ".."), instanceRoot: f.root, medium: f.medium });
  const receipt = await cell.invoke({}, { idempotencyKey: "tick:keep-everything" });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(f.medium.delivery.isDuplicate("victim", "old"), true, "90 days keeps a twenty-day-old row");

  // asked again with the shipped 14 days, the same row goes — which is what proves the override did it
  rmSync(join(f.root, "out", "config", "cells", "spool-janitor.json"));
  const strict = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: join(CELL_ROOT, "..", ".."), instanceRoot: f.root, medium: f.medium });
  const second = await strict.invoke({}, { idempotencyKey: "tick:forget-the-old" });
  assert.equal(second.status, "ok", second.error ?? "");
  assert.equal(f.medium.delivery.isDuplicate("victim", "old"), false, "and 14 days does not");

  f.medium.budget.close();
  rmSync(f.root, { recursive: true, force: true });
});

test("a housekeeping step cannot invent an operation, and cannot omit its policy", () => {
  const base = readFileSync(join(CELL_ROOT, "cell.toml"), "utf8");
  const bad = (toml) => {
    try {
      parseManifest(toml);
      return "";
    } catch (e) {
      return e.message;
    }
  };
  assert.match(bad(base.replace('action = "delivery.prune"', 'action = "delivery.wipe"')), /catalogue/);
  assert.match(bad(base.replace("retention_days = 14", "")), /retention_days > 0/);
  assert.match(bad(base.replace("retention_days = 14", 'module = "steps/prune.mjs"')), /no module/);
  assert.match(bad(base.replace('needs = ["delivery", "journal", "clock"]', 'needs = ["journal"]')), /needs "delivery"/);
});
