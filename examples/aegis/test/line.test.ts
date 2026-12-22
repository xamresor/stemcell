// The Stem Cell side of the line, with a stand-in for the gate. The real one: npx tsx examples/aegis/run.ts
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasJail, ready, runScenarios } from "../scenarios.js";

test("a clean payment goes out, a dirty one waits for a person", async (t) => {
  const jail = hasJail();
  const work = mkdtempSync(join(tmpdir(), "sc-line-"));
  const gate = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "stand-in.ts"), work], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await ready(gate);
    const checks = await runScenarios(work, jail);
    assert.ok(checks.length >= 15);
    assert.deepEqual(checks.filter((c) => !c.ok), []);
    await t.test("the paying worker is shut in", { skip: jail ? false : "bubblewrap does not work here: isolation is NOT checked" }, () => {
      assert.equal(checks.filter((c) => c.name.includes("jail") || c.name.startsWith("…")).length, 5);
    });
  } finally {
    gate.kill();
    rmSync(work, { recursive: true, force: true });
  }
});
