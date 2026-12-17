// The reading half through layer 2. The tests next door are v2's, ported with nothing changed but their
// import paths — twice now, the second time when this half was cut out of crm-view on 2026-08-02.
//
// What this file checks is the part that keeps moving: the card store's location is a DEPLOYMENT fact,
// so the same state must come out of config plus layer 2's paths on any machine.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { buildStore, writeStore } from "./seed.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-07-18T12:00:00Z");

const REGISTRY = new StaticRegistry([
  { name: "crm-gather", domain: "observability", workflow: "crm-gather", consumes: ["task.crm.refresh_due"], produces: ["task.crm.gathered"], cell_contract_version: 1 },
  { name: "crm-view", domain: "observability", workflow: "crm-view", consumes: ["task.crm.gathered"], produces: [], cell_contract_version: 1 },
]);

test("the manifest reads and never writes, and it has no window at all", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.produces, ["task.crm.gathered"], "it hands the state on; a reader that writes a card is a second writer");
  assert.deepEqual(m.effects, [], "reading a directory the deployment named is not an effect");
  assert.equal(m.serve, undefined, "the page is crm-view's — this half is a worker");
  assert.ok(!m.needs.includes("model"), "born terminally differentiated — nothing here can spend");
  assert.deepEqual(m.health!.paths, ["{{config.dataDir}}"], "the card store is a deployment fact, checked before a release is switched to");
});

test("a refresh reads the картотека from wherever this deployment keeps it, and puts it on the wire", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-crm-"));
  const cards = join(root, "kartoteka");
  mkdirSync(cards, { recursive: true });
  writeStore(cards, buildStore(NOW));

  // the target's own say: point the cartridge at this machine's card store, without editing it
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "crm-gather.json"), JSON.stringify({ dataDir: cards }));

  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({}, { idempotencyKey: "refresh:1" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.costUsd, 0);
  assert.equal(receipt.emitted.length, 1, "produces[] has one type, so layer 2 emits it — no cell code involved");

  // What actually reached the drawing half.
  const claimed = medium.delivery.claimNext("crm-view");
  assert.ok(claimed, "the contact rule delivered it; nobody named a recipient");
  const state = JSON.parse(claimed.body).metadata["stemcell.payload"];
  assert.ok(state.counts.people > 0);
  assert.ok(state.candidacies.some((c: { personName: string }) => c.personName.startsWith("Andris Kaln")), "the joins happened: a name, not a raw id");

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a missing card store is a health question, not a crash at three in the morning", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-crm-empty-"));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "crm-gather.json"), JSON.stringify({ dataDir: join(root, "nothing-here") }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({}, { idempotencyKey: "refresh:empty" });

  // An empty store is not an error — it is an empty картотека. The declared health path is what
  // refuses the release on a machine where the store should exist and does not.
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const claimed = medium.delivery.claimNext("crm-view");
  assert.ok(claimed, "an empty картотека is still delivered — an empty store is not an absent one");
  assert.equal(JSON.parse(claimed.body).metadata["stemcell.payload"].counts.people, 0);

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});
