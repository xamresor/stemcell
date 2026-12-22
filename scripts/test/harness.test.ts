// The harness judges everything else, so the two parts that decide what it proves are tested themselves.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "../../cell/src/manifest.js";
import { whyNotHere } from "../../harness/needs.js";
import { FIXED } from "../../harness/playgrounds/playgrounds.js";
import { runSeed } from "../../harness/playgrounds/seed.js";

const manifest = (extra: string, effects = "[]") =>
  parseManifest(`name = "a"\ndomain = "d"\nworkflow = "w"\ncell_contract_version = 1\nconsumes = []\nproduces = []\nconcurrency = 1\nqueue_limit = 5\nneeds = []\neffects = ${effects}\n[[steps]]\nname = "do"\nexecutor = "code"\nmodule = "steps/do.mjs"\n${extra}`);

test("a worker is switched off for a need it declares, and for nothing else", () => {
  assert.equal(whyNotHere(manifest(""), {}), undefined);
  assert.match(whyNotHere(manifest("", '["external.send"]'), {})!, /grant/);
  assert.match(whyNotHere(manifest('[health]\nenv = ["TOKEN"]'), {})!, /secret/);
  assert.match(whyNotHere(manifest('[health]\ncommands = ["qmd"]'), {})!, /program/);
  assert.match(whyNotHere(manifest('[health]\nconfig = ["dir"]'), { dir: "" })!, /setting: dir/);
  assert.equal(whyNotHere(manifest('[health]\nconfig = ["dir"]\npaths = ["{{config.dir}}"]'), { dir: "/no/such" }), undefined, "a broken path is a finding, not a reason to look away");
});

test("the seed agent is given the ceiling, and a run that reports no cost is counted as all of it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sc-seed-"));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  // a stand-in for the agent: no model is called anywhere in this test
  const agent = (body: string): void => {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "claude"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, "bin", "claude"), 0o755);
  };
  process.env.PATH = `${join(dir, "bin")}:${path ?? ""}`;
  const seed = () => runSeed(FIXED[0]!, dir, dir, { capUsd: 3, model: "none", timeoutMs: 5000 });

  agent(`printf '%s\\n' "$@" > "${dir}/args"; echo '{"total_cost_usd": 1.5}'`);
  assert.equal(seed().costUsd, 1.5);
  assert.match(readFileSync(join(dir, "args"), "utf8"), /--max-budget-usd\n3\n/);

  agent("exit 1");
  const dead = seed();
  assert.equal(dead.costUsd, 3);
  assert.match(dead.error!, /no cost was reported/);
});
