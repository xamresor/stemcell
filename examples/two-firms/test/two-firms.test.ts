import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { play } from "../story.js";

test("a worker of one firm orders from a worker of another, and nobody is needed until something is wrong", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "sc-firms-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const checks = await play(work);
  assert.ok(checks.length >= 9);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
});
