// scripts/schema.ts as land.ts uses it: ask the old release what it reads, have the new one step down to that.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LADDERS } from "../../medium/src/migrate.js";
import { Spool } from "../../medium/src/spool.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const schema = (...args: string[]) => spawnSync(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "scripts", "schema.ts"), ...args], { encoding: "utf8" });

test("--wanted names every store and its top, one per line, without touching an instance", () => {
  assert.deepEqual(schema("--wanted").stdout.trim().split("\n"), LADDERS.map((l) => `${l.label} ${l.ladder.length}`));
});

test("a store steps down to what was asked and back up, and the messages in it are still owed", (t) => {
  const instance = mkdtempSync(join(tmpdir(), "sc-schema-"));
  t.after(() => rmSync(instance, { recursive: true, force: true }));
  const bus = join(instance, "out", "bus.sqlite");
  const first = new Spool(bus);
  first.enqueue("worker", { idemKey: "one", type: "task.demo", body: "{}" });
  first.close();

  const top = LADDERS.find((l) => l.label === "bus")!.ladder.length;
  const down = schema("--instance", instance, "--down-to", "bus=0");
  assert.equal(down.status, 0, down.stderr);
  assert.match(down.stdout, new RegExp(`bus +${top} → 0`));
  assert.match(schema("--instance", instance).stdout, /bus +0 +BEHIND/);
  assert.equal(schema("--instance", instance, "--up").status, 0);

  const again = new Spool(bus);
  assert.equal(again.depth("worker"), 1);
  again.close();
});

test("two directions at once and a target that is no number are refused", (t) => {
  const instance = mkdtempSync(join(tmpdir(), "sc-schema-"));
  t.after(() => rmSync(instance, { recursive: true, force: true }));
  new Spool(join(instance, "out", "bus.sqlite")).close();
  assert.equal(schema("--instance", instance, "--up", "--down-to", "0").status, 2);
  assert.equal(schema("--instance", instance, "--down-to", "bus=one").status, 1);
});
