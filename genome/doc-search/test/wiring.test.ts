// The cell through layer 2. It shells out to qmd, so it skips where qmd is not installed rather than
// failing there — the same lesson the clean room taught with python3: a test that needs a declared
// runtime is judging the machine when that runtime is missing, and health is what refuses the cartridge.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, parseManifest } from "@stem-cell/cell";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const hasQmd = spawnSync("which", ["qmd"]).status === 0;

test("the manifest declares the territory it cannot ship", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.health!.config, ["kbRoot"]);
  assert.deepEqual(m.health!.paths, ["{{config.kbRoot}}"], "v2 needed a TypeScript probe for exactly this");
  assert.deepEqual(m.health!.commands, ["qmd"]);
  assert.deepEqual(m.produces, [], "read-only: it answers questions and changes nothing");
  assert.deepEqual(m.effects, []);
  assert.equal(m.serve!.routes.filter((r) => r.kind === "render").length, 3, "three questions, one workflow");
  assert.ok(!("port" in m.serve!), "the door owns the port, not the cartridge — and since 3.x the manifest type has no such field at all");
});

test(
  "a query runs the workflow and leaves all three answers on disk",
  { skip: hasQmd ? false : "no qmd here — the index this cell wraps is a deployment requirement, and health says so" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "sc3-docs-"));
    const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
    const medium = {
      delivery: new MemoryDelivery({ clock }),
      journal: new MemoryJournal(clock),
      budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
      clock,
    };
    const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium });
    // a page is not woken by the wire: the door renders it, and so does a test
    const receipt = await cell.render({ query: { q: "cell anatomy", mode: "fast" } }, "ask:1");

    assert.equal(receipt.status, "ok", receipt.error ?? "");
    assert.equal(receipt.costUsd, 0, "the index does the retrieval — nothing here spends");
    // all three every run: a render route serves what this run produced, and a leftover file would
    // answer this request with the previous person's question
    assert.equal(receipt.evidence.length, 3);
    const results = JSON.parse(readFileSync(receipt.evidence.find((p) => p.endsWith("search.json"))!, "utf8")) as { q: string; hits: unknown[] };
    assert.equal(results.q, "cell anatomy");

    medium.budget.close();
    rmSync(root, { recursive: true, force: true });
  },
);
