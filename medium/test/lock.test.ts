// One process at a time, by a file.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeLock } from "../src/lock.js";

test("whoever comes second is refused, and what a killed process or an older release left behind holds nobody", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  const path = join(dir, "x.lock");
  const release = takeLock(path)!;
  assert.equal(takeLock(path), undefined, "the same process does not get it twice");
  const other = `import { takeLock } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "lock.ts"))}; console.log(takeLock(${JSON.stringify(path)}) === undefined ? "refused" : "got it"); process.kill(process.pid, "SIGKILL");`;
  const ask = (): string => spawnSync(process.execPath, [...process.execArgv, "--import", "tsx", "--input-type=module", "-e", other], { encoding: "utf8", cwd: import.meta.dirname }).stdout.trim();
  assert.equal(ask(), "refused");
  release();
  assert.equal(ask(), "got it");
  takeLock(path)!();
  for (const left of [String(process.pid), "", "not a database at all, and longer than the header of one, which is a hundred bytes. ".repeat(3)]) {
    writeFileSync(path, left);
    takeLock(path)!();
  }
  rmSync(dir, { recursive: true, force: true });
});
