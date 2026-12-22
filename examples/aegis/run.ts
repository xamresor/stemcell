#!/usr/bin/env tsx
// npx tsx examples/aegis/run.ts   — Stem Cell and the real Aegis, a made-up bank, no network after the install.
// AEGIS_PYTHON=<python with aegis_firewall> skips the install. --without-jail runs the workers unprotected.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HERE } from "./one-cell.js";
import { hasJail, ready, runScenarios } from "./scenarios.js";

const python = process.env.AEGIS_PYTHON ?? execFileSync(join(HERE, "setup.sh"), { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim().split("\n").at(-1)!;
if (process.env.AEGIS_PYTHON) {
  const read = "import json; from importlib.metadata import distribution as d; print(json.loads(d('aegis-action-firewall').read_text('direct_url.json') or '{}').get('vcs_info', {}).get('commit_id', 'unknown'))";
  console.log(`Aegis from AEGIS_PYTHON, commit ${execFileSync(python, ["-I", "-c", read], { encoding: "utf8" }).trim()} (this example was written for the one in setup.sh)`);
}
const jail = hasJail();
if (!jail && !process.argv.includes("--without-jail")) {
  console.error("bubblewrap does not work here, so nothing would keep the paying worker from the network. Install it, or add --without-jail to see the line without this protection.");
  process.exit(2);
}
// The gate alone first: what a crash between two writes leaves behind.
execFileSync(python, ["-I", join(HERE, "test", "gate_crash.py")], { stdio: "inherit" });
const work = mkdtempSync(join(tmpdir(), "sc-aegis-"));
const gate = spawn(python, ["-I", join(HERE, "gate.py"), work], { stdio: ["ignore", "pipe", "inherit"] });
let failed = 1;
try {
  await ready(gate);
  if (!jail) console.log("bubblewrap does not work here: the workers run WITHOUT the jail, and the jail checks are skipped");
  const checks = await runScenarios(work, jail);
  for (const c of checks) console.log(`${c.ok ? "✅" : "❌"} ${c.name}\n     ${c.saw.slice(0, 200)}`);
  failed = checks.filter((c) => !c.ok).length;
  console.log(`\n${checks.length - failed} of ${checks.length} checks hold`);
} finally {
  gate.kill();
  if (failed) console.log(`left for a look: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
