// Health answers before a release is switched to, so it has to read a path the way the worker will.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkCell } from "../src/health.js";
import { parseManifest } from "../src/manifest.js";

test("a path under ~ is looked for in the home folder, and a folder is asked whether it can be written", async () => {
  const cellRoot = mkdtempSync(join(tmpdir(), "health-"));
  const manifest = parseManifest(`
name = "reader"
domain = "demo"
workflow = "read"
consumes = ["task.demo.asked"]
produces = []
needs = ["delivery", "journal", "clock"]

[health]
paths = ["{{config.dir}}", "~/no-such-folder-of-stem-cell"]
writable = [".", "nowhere"]

[[steps]]
name = "look"
executor = "observe"
view = "inbox"
`);
  const paths = { cellRoot, cellOut: cellRoot, cellRuns: cellRoot, instanceRoot: cellRoot };
  const report = await checkCell({ manifest, config: { dir: "~" }, paths, enabled: true, grants: [] });
  const probe = (label: string) => report.probes.find((p) => p.label === label);
  assert.equal(probe("path {{config.dir}}")?.ok, true);
  assert.equal(probe("path ~/no-such-folder-of-stem-cell")?.ok, false);
  assert.equal(probe("path ~/no-such-folder-of-stem-cell")?.detail, join(homedir(), "no-such-folder-of-stem-cell"));
  assert.equal(probe("writable .")?.ok, true);
  assert.equal(probe("writable nowhere")?.ok, false);
  rmSync(cellRoot, { recursive: true, force: true });
});
