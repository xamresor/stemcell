// The nurse through layer 2: two declared observations and one pure judgement, and what reaches the wire.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

const REGISTRY = new StaticRegistry([
  { name: "nurse", domain: "ops", workflow: "health-sweep", consumes: ["task.ops.sweep_due"], produces: ["task.ops.cell_unhealthy", "task.ops.cell_recovered", "task.ops.complexity_exceeded", "task.ops.step_codifiable", "task.ops.diagnostic_alert"], cell_contract_version: 1, steps: [{ name: "look", executor: "observe" }, { name: "codes", executor: "observe" }, { name: "judge", executor: "code" }] },
  // a cell with five steps and a stable generative one: both checks have something to say about it
  { name: "drafter", domain: "uat", workflow: "spec", consumes: [], produces: [], cell_contract_version: 1, steps: [{ name: "a", executor: "ai" }, { name: "b", executor: "code" }, { name: "c", executor: "code" }, { name: "d", executor: "code" }, { name: "e", executor: "code" }] },
  { name: "listener", domain: "ops", workflow: "w", consumes: ["task.ops.complexity_exceeded", "task.ops.step_codifiable"], produces: [], cell_contract_version: 1 },
]);

test("the manifest says only facts, and nothing it produces is an imperative", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, [], "she reads projections and draws conclusions: that changes nothing");
  assert.ok(!m.needs.includes("model"), "zero LLM");
  for (const t of m.produces) {
    assert.ok(!/_requested$/.test(t), `${t} names an action she does not perform — the v2 mistake`);
  }
  assert.equal(m.steps.map((s) => s.executor).join(","), "observe,observe,code");
});

test("a tick becomes verdicts on the wire, and the sweep state survives to the next one", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-nurse-"));
  const clock = fixedClock(Date.parse("2026-08-02T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
  };
  // Enough identical ok runs of drafter's ai step that its stability is measurable, not unknown —
  // and, since 2026-08-02, a full SHADOW sample too: the last fifty answers, unless the owner says another
  // number. Stability alone stopped being enough to earn the word `codable`: it says the step keeps giving
  // the same answer, not that anybody's code reproduced it. See genome/nurse/steps/maturation.ts.
  for (let i = 0; i < 50; i++) {
    medium.journal.append({ runId: `r${i}`, cell: "drafter", step: "a", executor: "ai", ms: 1, outputHash: "same", status: "ok", shadowMatched: true });
    clock.advance(1000);
  }

  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({}, { idempotencyKey: "tick:1" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.costUsd, 0);
  const sent = receipt.emitted.map((e) => e.consumers).flat();
  assert.ok(sent.includes("listener"), "the contact rule delivered the verdicts; she named nobody");
  const types = receipt.emitted.length;
  assert.equal(types, 2, "five steps is too complex, and a stable-AND-shadowed ai step is a crystallization candidate");
  // FanOut carries who got it, not what it was, so the types are read off the wire itself.
  const delivered: string[] = [];
  for (;;) {
    const c = medium.delivery.claimNext("listener");
    if (!c) break;
    delivered.push(String((JSON.parse(c.body) as { metadata: Record<string, unknown> }).metadata["stemcell.type"]));
    medium.delivery.complete(c.seq, c.attempts);
  }
  assert.ok(delivered.includes("task.ops.complexity_exceeded"));
  assert.ok(delivered.includes("task.ops.step_codifiable"), "the codable verdict is the one that needed shadow evidence");

  // the second sweep says nothing new: the episode latch is what makes a verdict worth reading
  const again = await cell.invoke({}, { idempotencyKey: "tick:2" });
  assert.equal(again.status, "ok", again.error ?? "");
  assert.equal(again.emitted.length, 0);

  const state = JSON.parse(readFileSync(join(root, "out", "cells", "nurse", "sweeps.json"), "utf8")) as { sweep: number };
  assert.equal(state.sweep, 2, "the state is hers and it survives the run — a latch that resets is not a latch");

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});
