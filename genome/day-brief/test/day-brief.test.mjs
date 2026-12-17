// The cell's own suite. Note what it does not do: it never imports layer 2 to test the verifier, and
// it runs the whole cell without a Google account, because a cell you cannot exercise offline is a
// cell nobody will touch after the person who wrote it moves on.
//
// Collecting became its own cell on 2026-08-02 (two verbs, two cells), so the worker's tests are in
// genome/day-collect. What is left here is the half that costs money and the half that checks it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, makeTick, parseManifest } from "@stem-cell/cell";
import { readFileSync } from "node:fs";
import verifier, { briefPath, inspectBrief } from "../steps/deliver.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EMPTY = { date: "2026-08-01", counts: { meetings: 0, mail: 0 }, notCovered: [] };
const GOOD = [
  "A light day: no meetings, two mails worth a look.",
  "",
  "## Meetings",
  "none",
  "",
  "## Mail",
  "- anna@example.lv: candidate shortlist",
  "",
  "Not in this brief: eleven unread newsletters were not classified.",
].join("\n");

test("the manifest parses, and it declares exactly what it may touch", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, ["corpus.egress"], "effects must survive TOML — below [budget] they would vanish");
  assert.deepEqual(m.consumes, ["task.brief.collected"], "woken by what day-collect produced, not by the schedule");
  assert.deepEqual(m.produces, ["task.brief.ready"]);
  assert.deepEqual(m.steps.map((st) => st.name), ["compose", "deliver"], "the collecting verb left on 2026-08-02");
  assert.ok(m.needs.includes("model"), "a cell with an ai step must declare the port it needs");
  assert.equal(m.health, undefined, "OAuth credentials and python3 are the other cell's problem now");
});

test("a good brief passes", () => {
  assert.deepEqual(inspectBrief(GOOD, EMPTY), []);
});

test("a brief that invents meetings is refused", () => {
  const invented = GOOD.replace("A light day: no meetings, two mails worth a look.", "A busy day: 3 meetings back to back, no free block before the afternoon.");
  assert.deepEqual(inspectBrief(invented, EMPTY), ["the brief claims meetings the calendar did not return"]);
});

test("a brief that hides what it could not read is refused", () => {
  const problems = inspectBrief(GOOD.replace("Not in this brief: eleven unread newsletters were not classified.", "Have a nice day."), {
    ...EMPTY,
    notCovered: ["mail unavailable: quota"],
  });
  assert.deepEqual(problems, ["something was unreadable and the brief does not say so"]);
});

test("an unfilled placeholder never reaches a person", () => {
  assert.ok(inspectBrief(`Today is {{input.date}} and ${GOOD}`, EMPTY).includes("an unfilled template placeholder survived into the file"));
});

test("the verifier hands the run to a person WITH the reason, not as a missing file", async () => {
  const ctx = { input: EMPTY, paths: { cellOut: "/definitely/not/here" } };
  const res = await verifier(ctx);
  assert.match(res.needsHuman, /never written/);
  assert.equal(res.evidence, undefined, "there is no artifact to point at, and pretending otherwise loses the reason");
});

// The whole cell, end to end, with a model that writes a file instead of costing money. No python3
// and no fixture any more: this half is woken by an envelope carrying what the other half collected,
// which is exactly what makes it exercisable anywhere.
test("a collected day becomes a verified brief, and the brief is announced", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-brief-"));
  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  const collected = { date: "2026-08-01", meetings: [], mail: [{ from: "anna@example.lv", subject: "candidate shortlist" }], notCovered: ["eleven newsletters skipped"], counts: { meetings: 0, mail: 1 } };

  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
    // a model that does what the prompt tells it: return the file, and nothing else
    model: {
      name: "writes-the-file",
      call: async ({ prompt }) => {
        const name = /ONE file named (\S+\.md)/.exec(prompt)?.[1];
        assert.ok(name, "the prompt must name the file the brief is returned as");
        assert.match(prompt, /candidate shortlist/, "the collected data reached the prompt through the envelope");
        // no hands: the brief travels in the answer and layer 2 writes it (files_to)
        return { text: `=== file: ${name} ===\n${GOOD}\n=== end ===`, costUsd: 0.004 };
      },
    },
  };

  const asShipped = await Cell.open({ cellRoot: CELL_ROOT, instanceRoot: root, medium, grants: ["corpus.egress"] });
  assert.equal(asShipped.enabled, false, "as shipped, this cartridge is off until the Google half has run once");

  // The target's own say, in the layer that never ships. One signed package, machines that disagree.
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "day-brief.json"), JSON.stringify({ enabled: true }));
  const live = await Cell.open({ cellRoot: CELL_ROOT, instanceRoot: root, medium, grants: ["corpus.egress"] });
  assert.equal(live.enabled, true, "the target switched it on without touching the package");

  const receipt = await live.invoke(collected, { idempotencyKey: "collected:2026-08-01" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(receipt.steps.map((st) => st.name), ["compose", "deliver"]);
  assert.equal(receipt.evidence.length, 1);
  assert.equal(receipt.emitted.length, 1, "produces[] has one type, so layer 2 emits it — no cell code involved");
  assert.equal(receipt.costUsd, 0.004);

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});
