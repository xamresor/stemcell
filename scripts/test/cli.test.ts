// The command line itself: what it refuses, and what it must not change by being asked.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Ledger, SqliteJournal } from "@stem-cell/medium";
import { humanInbox } from "../../cell/src/projections.js";
import { instanceFlag, readArgs } from "../cli/args.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

function cli(instance: string, args: string[], env: Record<string, string> = {}): { code: number | null; out: string } {
  const { NODE_TEST_CONTEXT: _c, STEM_CELL_BUDGET: _b, ...rest } = process.env;
  const r = spawnSync(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "scripts", "stem-cell.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...rest, ...env, STEM_CELL_INSTANCE: instance },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const fresh = (): { dir: string; done: () => void } => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

test("the worker's name is found wherever the options stand", () => {
  for (const argv of [["--max", "1", "crm-view"], ["crm-view", "--max", "1"], ["--max=1", "crm-view"]]) {
    const args = readArgs(argv, { max: { type: "string" } }, 1);
    assert.deepEqual([args.names, args.number("max")], [["crm-view"], 1]);
  }
});

test("an unknown option, a spare name and a number that is not one are errors", () => {
  assert.throws(() => readArgs(["--maks", "1"], { max: { type: "string" } }), /--maks/);
  assert.throws(() => readArgs(["a", "b"], {}, 1), /unexpected argument: b/);
  for (const bad of ["ten", "", "-1"]) assert.throws(() => readArgs([`--max=${bad}`], { max: { type: "string" } }).number("max"), /--max must be a number/);
});

test("--instance is read in both spellings", () => {
  assert.equal(instanceFlag(["run", "x", "--instance", "/a"]), "/a");
  assert.equal(instanceFlag(["run", "--instance=/b"]), "/b");
  assert.equal(instanceFlag(["run"]), undefined);
});

test("asking a question does not change the owner's budget", () => {
  const { dir, done } = fresh();
  cli(dir, ["inbox"], { STEM_CELL_BUDGET: "1" });
  assert.equal(cli(dir, ["codes"]).code, 0);
  const ledger = new Ledger(join(dir, "out", "budget.sqlite"));
  assert.equal(ledger.limit(), 1);
  ledger.close();
  done();
});

test("a command nobody wrote, and an option nobody declared, stop before any work", () => {
  const { dir, done } = fresh();
  assert.equal(cli(dir, ["toString"]).code, 2);
  const r = cli(dir, ["pump", "--maks", "1"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /--maks/);
  done();
});

test("a copy that stays silent is one thing to look at, and it closes when the copy is back", () => {
  const { dir, done } = fresh();
  const beats = join(dir, "out", "heartbeat");
  mkdirSync(beats, { recursive: true });
  const beat = (at: number): void => {
    const when = new Date(at).toISOString();
    writeFileSync(join(beats, "crm-view_1.json"), JSON.stringify({ id: "crm-view:1", role: "cell", pid: process.pid, startedAt: when, beatAt: when, everyMs: 15_000 }));
  };
  const waiting = (): number => {
    const journal = new SqliteJournal(join(dir, "out", "events.sqlite"));
    const n = humanInbox(journal).length;
    journal.close();
    return n;
  };
  beat(Date.now() - 3_600_000);
  assert.equal(cli(dir, ["supervise"]).code, 3);
  assert.equal(cli(dir, ["supervise"]).code, 3);
  assert.equal(waiting(), 1);
  beat(Date.now());
  assert.equal(cli(dir, ["supervise"]).code, 0);
  assert.equal(waiting(), 0);
  done();
});
