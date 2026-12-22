// The units are code too. The pump's loop runs here with stand-ins for `npx` and `sleep`; systemd is not needed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UNITS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "systemd");
const unit = (name: string): string => readFileSync(join(UNITS, name), "utf8");

test("the pump follows `current` to the next release, and five failures in a row end it", (t) => {
  const target = mkdtempSync(join(tmpdir(), "sc-unit-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const bin = join(target, "bin");
  mkdirSync(bin);
  for (const r of ["r1", "r2"]) {
    mkdirSync(join(target, r));
    writeFileSync(join(target, r, "v"), r);
  }
  const script = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  // one pass on r1; then a landing moves the link and cleans r1 away; one pass on r2; then only failures
  script("npx", `cat v >> "${target}/log"; echo >> "${target}/log"; [ "$(wc -l < "${target}/log")" -le 2 ]`);
  script("sleep", `ln -sfn "${target}/r2" "${target}/current"; rm -rf "${target}/r1"`);
  spawnSync("ln", ["-s", join(target, "r1"), join(target, "current")]);

  const loop = /^ExecStart=\/bin\/sh -c '(.*)'$/m.exec(unit("stem-cell-pump.service"))![1]!.replaceAll("@TARGET@", target).replaceAll("$$", "$");
  const r = spawnSync("/bin/sh", ["-c", loop], { cwd: join(target, "current"), encoding: "utf8", timeout: 20_000, env: { PATH: `${bin}:${process.env.PATH ?? ""}` } });
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(readFileSync(join(target, "log"), "utf8").trim().split("\n"), ["r1", "r2", "r2", "r2", "r2", "r2", "r2"]);
});

test("the target brings up supervision, and the guide installs and enables every unit it names", () => {
  assert.match(unit("stem-cell.target"), /^Wants=.*stem-cell-supervise\.timer/m);
  const guide = /```bash\n([\s\S]*?)```/.exec(unit("README.md"))![1]!;
  for (const timer of readdirSync(UNITS).filter((f) => f.endsWith(".timer"))) assert.ok(guide.includes(timer), `${timer} is never enabled`);
  assert.ok(guide.includes("stem-cell.target;"), "the target is copied, not only enabled");
});

test("every unit that runs workers or pages reads this machine's .env, and none requires it", () => {
  for (const name of ["pump", "cell@", "console", "door"]) assert.match(unit(`stem-cell-${name}.service`), /^EnvironmentFile=-@TARGET@\/state\/\.env$/m, name);
});
