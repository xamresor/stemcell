// The units are code too: what a person reads in the guide, and what systemd is told, must say the same.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UNITS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "systemd");
const unit = (name: string): string => readFileSync(join(UNITS, name), "utf8");

test("a stop lets a worker finish its message, and nothing in a unit forbids the jail", () => {
  for (const name of ["pump", "cell@"]) assert.match(unit(`stem-cell-${name}.service`), /^KillMode=mixed\nTimeoutStopSec=200$/m, name);
  assert.match(unit("stem-cell-pump.service"), /^ExecStart=.* pump --stay --max 50$/m); // follows `current`: pump.test.ts
  for (const f of readdirSync(UNITS).filter((f) => f.endsWith(".service"))) {
    assert.doesNotMatch(unit(f), /^Private|^Protect/m, `${f}: these need a user namespace, and bubblewrap cannot make its own inside one`);
    assert.match(unit(f), /^WorkingDirectory=@TARGET@\/current$/m, f);
    assert.match(unit(f), /^ExecStart=\/usr\/bin\/env node --import tsx scripts\/stem-cell\.ts [a-z]+/m, `${f}: npx would add two processes to every one`);
  }
});

test("the target brings up supervision, and the guide installs and enables every unit it names", () => {
  assert.match(unit("stem-cell.target"), /^Wants=.*stem-cell-supervise\.timer/m);
  const guide = /```bash\n([\s\S]*?)```/.exec(unit("README.md"))![1]!;
  for (const timer of readdirSync(UNITS).filter((f) => f.endsWith(".timer"))) assert.ok(guide.includes(timer), `${timer} is never enabled`);
  assert.ok(guide.includes("stem-cell.target;"), "the target is copied, not only enabled");
});

test("every unit reads this machine's .env, where the way to node stands too, and none requires it", () => {
  for (const f of readdirSync(UNITS).filter((f) => f.endsWith(".service"))) assert.match(unit(f), /^EnvironmentFile=-@TARGET@\/state\/\.env$/m, f);
});
