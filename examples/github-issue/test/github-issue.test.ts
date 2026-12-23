import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { play } from "../story.js";

test("an issue on GitHub is answered after the owner's yes, once and under the right issue", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "sc-issue-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const checks = await play(work);
  assert.ok(checks.length >= 8);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
});
