// Switching workers on and off, and what a person is asked for (2026-12-23). The terminal is a real one: `script` makes it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv, stripVTControlCharacters } from "node:util";
import { collect } from "@stem-cell/medium";
import { envLine } from "../cli/env-file.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const hasTerminal = spawnSync("script", ["-qec", "true", "/dev/null"]).status === 0;
/** mail-gateway is a Python program, and a worker whose program is missing stays off. */
const noPython = spawnSync("python3", ["--version"]).status !== 0 && "no python3 on this machine";

/** An installed machine: nothing runs until it is switched on. */
function machine(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "switch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ enabled: false }));
  writeFileSync(join(dir, "reload"), `#!/bin/sh\necho told >> "${dir}/told"\n`);
  chmodSync(join(dir, "reload"), 0o755);
  const { NODE_TEST_CONTEXT: _c, MAIL_PASSWORD: _m, ...rest } = process.env;
  const env = { ...rest, STEM_CELL_INSTANCE: dir };
  const command = (args: string[]): string[] => [process.execPath, "--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), ...args];
  const read = (file: string): string => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "");
  return {
    dir,
    read,
    json: (file: string) => JSON.parse(read(file) || "null") as Record<string, unknown> | null,
    async cli(...args: string[]) {
      const [node, ...argv] = command(args);
      // no terminal at all: a session of its own has none
      const r = await collect(spawn("setsid", ["-w", node!, ...argv], { cwd: ROOT, env }), { label: args.join(" "), timeoutMs: 60_000 });
      return { code: r.code, out: `${r.stdout}${r.stderr}` };
    },
    /** Types each answer when its question is on the screen. */
    async typed(args: string[], answers: [question: RegExp, answer: string][]) {
      const child = spawn("script", ["-qec", command(args).map((a) => `'${a}'`).join(" "), "/dev/null"], { cwd: ROOT, env });
      let seen = "";
      let at = 0;
      const left = [...answers];
      child.stdout.on("data", (d: Buffer) => {
        seen = stripVTControlCharacters(seen + d.toString()); // without the movements of the cursor
        if (left.length && left[0]![0].test(seen.slice(at))) {
          at = seen.length;
          child.stdin.write(left.shift()![1]);
        }
      });
      const r = await collect(child, { label: args.join(" "), timeoutMs: 60_000 });
      assert.deepEqual(left, [], `not asked: ${seen}`);
      return { code: r.code, screen: seen };
    },
  };
}

test("everything is off until it is switched on, and then it runs", async (t) => {
  const m = machine(t);
  assert.match((await m.cli("workers")).out, /^no worker is on here\n\noff:\n.*crm-gather/s);
  const none = await m.cli("health");
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, /\d+ worker\(s\) are off here: /);
  const on = await m.cli("on", "crm-gather");
  assert.equal(on.code, 0, on.out);
  assert.deepEqual(m.json("out/config/cells/crm-gather.json"), { enabled: true });
  assert.match((await m.cli("workers")).out, /^on:\n {2}crm-gather .*\n\noff:/s);
  assert.equal((await m.cli("run", "crm-gather")).code, 0);
  const off = await m.cli("off", "crm-gather");
  assert.match(off.out, /crm-gather is off/);
  assert.deepEqual(m.json("out/config/cells/crm-gather.json"), { enabled: false });
  assert.equal(m.read("told"), "told\ntold\n", "what runs already is told both times");
  assert.match((await m.cli("on", "crm-gathr")).out, /there is no worker "crm-gathr"/);
});

test("without a person it says what is missing, and a worker that would not work stays off", async (t) => {
  const m = machine(t);
  const bare = await m.cli("on", "mail-gateway");
  assert.equal(bare.code, 1);
  for (const said of [/--allow external\.send +it may send letters/, /--set user=… +your mail address/, /stem-cell secret MAIL_PASSWORD/]) assert.match(bare.out, said);
  assert.match((await m.cli("on", "mail-habits")).out, /--allow territory\.write +it may move letters out of your inbox/, "a permission is asked for in the worker's own words where it has some");
  const wrong = await m.cli("on", "code-graph", "--set", "graphPath=/nowhere/graph.json");
  assert.equal(wrong.code, 1, wrong.out);
  assert.match(wrong.out, /stays off, and nothing was written/);
  assert.equal(m.json("out/config/cells/code-graph.json"), null);
  assert.deepEqual(m.json("out/config/organism.json"), { enabled: false });
  const given = await m.cli("on", "ticket-triage", "--allow", "corpus.egress");
  assert.equal(given.code, 0, given.out);
  assert.deepEqual(m.json("out/config/organism.json"), { enabled: false, effects_allow: ["corpus.egress"] });
  assert.match((await m.cli("on", "ticket-triage", "--allow", "everything")).out, /there is no permission "everything"/);
  assert.doesNotMatch(given.out, /wait for money/);
  writeFileSync(join(m.dir, ".env"), "STEM_CELL_BUDGET=1\n");
  assert.match((await m.cli("on", "ticket-triage")).out, /ticket-triage is on[^]*its work will wait for money: the total budget is \$1 .* STEM_CELL_BUDGET must be at least 1\.5/);
});

test("a person is asked for exactly what is missing, and the password is neither shown nor kept anywhere but in .env", { skip: (!hasTerminal && "no `script` here to make a terminal") || noPython }, async (t) => {
  const m = machine(t);
  const answers: [RegExp, string][] = [[/May mail-gateway send letters.*\[y\/N\] $/s, "y\r"], [/your mail address: $/, "me@example.com\r"], [/not shown\): $/, "pa ss'word\r"]];
  // whoever names the servers is not asked which ones they are; without that they are looked up (setup.test.ts)
  const r = await m.typed(["on", "mail-gateway", "--set", "imapHost=imap.example.com", "--set", "smtpHost=smtp.example.com"], answers);
  assert.equal(r.code, 0, r.screen);
  assert.ok(!r.screen.includes("ss'word"));
  assert.match(r.screen, /your mail address: me@example\.com\r+\n/, "the question stays on the screen, and what is typed is there once");
  assert.deepEqual(m.json("out/config/cells/mail-gateway.json"), { imapHost: "imap.example.com", smtpHost: "smtp.example.com", user: "me@example.com", enabled: true });
  assert.equal(m.read(".env"), 'MAIL_PASSWORD="pa ss\'word"\n');
  assert.equal(statSync(join(m.dir, ".env")).mode & 0o777, 0o600);
  assert.equal((await m.cli("health", "mail-gateway")).code, 0, "a typed command reads the same .env as the units");

  const no = await m.typed(["on", "task-intake"], [[/\[y\/N\] $/, "\r"]]);
  assert.equal(no.code, 1);
  assert.equal(m.json("out/config/cells/task-intake.json"), null);
  const left = await m.typed(["secret", "SOME_KEY"], [[/not shown\): $/, "half\x03"]]);
  assert.notEqual(left.code, 0);
  assert.equal(m.read(".env"), 'MAIL_PASSWORD="pa ss\'word"\n');
  assert.equal((await m.typed(["secret", "MAIL_PASSWORD"], [[/not shown\): $/, "new\r"]])).code, 0);
  assert.equal(m.read(".env"), "MAIL_PASSWORD=new\n");
});

test("a line of .env reads the same to node as it was typed", () => {
  for (const v of ["plain", "with space", "a#b", "it's", 'say "x"', "$HOME", "back\\slash", "a=b", ""]) assert.equal(parseEnv(envLine("K", v)).K, v, v);
  assert.throws(() => envLine("K", `both ' and "`), /quotes/);
  assert.throws(() => envLine("K", "two\nlines"), /line/);
  assert.throws(() => envLine("no-name", "x"), /name of a variable/);
});
