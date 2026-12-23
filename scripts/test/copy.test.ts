// A life in a file (2026-12-23): `copy`, `move` and `restore`, each in a process of its own, with a worker that this
// machine wrote itself. The paths, the queue, the secrets and the memory have to work in another folder.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parseEnv } from "node:util";
import { Spool } from "@stem-cell/medium";
import { makeEnvelope } from "@stem-cell/cell";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PASSWORD = "correct horse battery";
const TOKEN = "123456:a-token-of-this-machine";

const MANIFEST = `
name = "keeper"
domain = "test"
workflow = "keeper"
consumes = ["task.test.keep"]
produces = []
cell_contract_version = 1
cell_version = "0.1.0"
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "keep"
executor = "code"
module = "steps/keep.mjs"
`;
/** Reads the file that the message names, and keeps what it read. With `until` it waits for that file first. */
const STEP = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default async function keep(ctx) {
  const { file, until } = ctx.input;
  while (until && !existsSync(until)) await new Promise((done) => setTimeout(done, 20));
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const kept = join(ctx.paths.cellOut, ctx.messageKey + ".kept");
  writeFileSync(kept, readFileSync(file, "utf8").toUpperCase());
  return { output: { kept }, evidence: [kept] };
}
`;

function machine(dir: string, name: string, env: string): { root: string; own: string; cli(...argv: string[]): Promise<{ code: number | null; out: string }>; heard(words: string, then: () => void): void; ask(key: string, input: object): void; owed(): number } {
  const root = join(dir, name);
  const own = join(root, "out", "cells", "keeper");
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ enabled: false, machine: name }));
  writeFileSync(join(root, "out", "config", "cells", "keeper.json"), JSON.stringify({ enabled: true, folder: root, elsewhere: join(dir, "letters") }));
  writeFileSync(join(root, ".env"), env, { mode: 0o600 });
  let hear: ((said: string) => void) | undefined;
  return {
    root,
    own,
    cli: (...argv) =>
      new Promise((done) => {
        const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
        const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), ...argv], { cwd: ROOT, detached: true, env: { ...rest, STEM_CELL_INSTANCE: root, STEM_CELL_COPY_PASSWORD: PASSWORD } });
        let out = "";
        for (const s of [child.stdout, child.stderr])
          s.on("data", (d) => {
            out += String(d);
            hear?.(out);
          });
        child.once("close", (code) => done({ code, out }));
      }),
    /** as soon as a command has said these words */
    heard(words, then) {
      hear = (said) => {
        if (!said.includes(words)) return;
        hear = undefined;
        then();
      };
    },
    ask(key, input) {
      const bus = new Spool(join(root, "out", "bus.sqlite"));
      bus.enqueue("keeper", { idemKey: key, type: "task.test.keep", body: JSON.stringify(makeEnvelope({ type: "task.test.keep", payload: input as Record<string, unknown>, source: "test", idempotencyKey: key })) });
      bus.close();
    },
    owed() {
      const bus = new Spool(join(root, "out", "bus.sqlite"));
      const { length } = bus.owed();
      bus.close();
      return length;
    },
  };
}

/** A machine with a worker of its own, which has kept one letter already and has a store beside it. */
async function lived(t: TestContext): Promise<{ dir: string; old: ReturnType<typeof machine>; letters: string }> {
  const dir = mkdtempSync(join(tmpdir(), "sc-copy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const letters = join(dir, "letters");
  mkdirSync(letters);
  const old = machine(dir, "old", `TELEGRAM_BOT_TOKEN=${TOKEN}\nPATH=/old/bin\nSTEM_CELL_CONSOLE_PORT=8899\n`);
  mkdirSync(join(old.root, "genome", "keeper", "steps"), { recursive: true });
  writeFileSync(join(old.root, "genome", "keeper", "cell.toml"), MANIFEST);
  writeFileSync(join(old.root, "genome", "keeper", "steps", "keep.mjs"), STEP);
  mkdirSync(old.own, { recursive: true });
  writeFileSync(join(old.own, "in.txt"), "a letter");
  const notes = new DatabaseSync(join(old.own, "notes.sqlite"));
  notes.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (words TEXT); INSERT INTO notes VALUES ('kept in a store')");
  notes.close();
  old.ask("first", { file: join(old.own, "in.txt") });
  const { out } = await old.cli("pump");
  assert.match(out, /keeper: ok/);
  return { dir, old, letters };
}

test("a copy opens with its password only, and a life goes on from it in another folder", async (t) => {
  const { dir, old, letters } = await lived(t);
  old.ask("second", { file: join(old.own, "in.txt") });
  const made = await old.cli("copy", dir);
  assert.equal(made.code, 0, made.out);
  const file = join(dir, readdirSync(dir).find((f) => /^stem-cell-\d{4}-\d\d-\d\d-\d{4}\.copy$/.test(f))!);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file).includes(TOKEN) && !readFileSync(file).includes("keeper"), "nothing in it can be read");
  assert.ok(made.out.includes(letters), "the owner hears of a folder that is not in it");
  assert.deepEqual(readdirSync(join(old.root, "out")).filter((f) => f === ".copying"), []);
  assert.match((await old.cli("copy", file)).out, /is there already/);

  const fresh = machine(dir, "new", "PATH=/new/bin\nSTEM_CELL_CONSOLE_PORT=9001\nSTEM_CELL_CONSOLE_PASSWORD=its-own\n");
  const before = readFileSync(join(fresh.root, "out", "config", "organism.json"), "utf8");
  const damaged = join(dir, "damaged.copy");
  const bytes = readFileSync(file);
  bytes[bytes.length >> 1]! ^= 1;
  writeFileSync(damaged, bytes);
  assert.match((await fresh.cli("restore", damaged)).out, /does not open: either this is not its password, or the file is damaged/);
  assert.match((await fresh.cli("restore", file)).out, /1 message\(s\) were waiting .*keeper 1.*--queue keep, or --queue aside/s, "what the other machine has done since, nobody here can know");
  assert.equal(readFileSync(join(fresh.root, "out", "config", "organism.json"), "utf8"), before, "and nothing has changed until it is said");
  assert.ok(!existsSync(join(fresh.root, "genome")));

  renameSync(old.root, join(dir, "gone")); // so a path into the old folder leads nowhere
  const done = await fresh.cli("restore", file, "--queue", "keep");
  assert.equal(done.code, 0, done.out);
  assert.deepEqual({ ...parseEnv(readFileSync(join(fresh.root, ".env"), "utf8")) }, { TELEGRAM_BOT_TOKEN: TOKEN, PATH: "/new/bin", STEM_CELL_CONSOLE_PORT: "9001" }, "the secrets of the life, the programs and the port of the machine");
  assert.equal((JSON.parse(readFileSync(join(fresh.root, "out", "config", "cells", "keeper.json"), "utf8")) as { folder: string }).folder, fresh.root);
  assert.equal(readFileSync(join(fresh.own, "first.kept"), "utf8"), "A LETTER");
  const notes = new DatabaseSync(join(fresh.own, "notes.sqlite"), { readOnly: true });
  assert.deepEqual({ ...notes.prepare("SELECT words FROM notes").get() }, { words: "kept in a store" });
  notes.close();
  const aside = join(fresh.root, readdirSync(fresh.root).find((f) => f.startsWith("before-"))!);
  assert.match(readFileSync(join(aside, ".env"), "utf8"), /its-own/, "what was here lies aside");
  assert.ok(existsSync(join(aside, "out", "bus.sqlite")));

  const bus = new Spool(join(fresh.root, "out", "bus.sqlite"));
  assert.match(bus.paused()!, /another life is being put in place/, "nobody starts before the processes have read the new settings");
  bus.pause();
  bus.close();
  const worked = await fresh.cli("pump");
  assert.match(worked.out, /keeper: ok/, worked.out);
  assert.equal(readFileSync(join(fresh.own, "second.kept"), "utf8"), "A LETTER", "the message that waited named its file by the old path");
  const events = new DatabaseSync(join(fresh.root, "out", "events.sqlite"), { readOnly: true });
  assert.equal((events.prepare("SELECT COUNT(*) AS n FROM events WHERE cell = 'keeper' AND step = 'keep'").get() as { n: number }).n, 2, "its journal goes on where the old one ended");
  events.close();
});

test("after a move nobody works at the old place, and what waited is done at the new one without a question", async (t) => {
  const { dir, old } = await lived(t);
  old.ask("second", { file: join(old.own, "in.txt") });
  const file = join(dir, "life.copy");
  assert.equal((await old.cli("move", file)).code, 0);
  const rests = await old.cli("pump");
  assert.match(rests.out, /nobody works here now: this Stem Cell has moved to another machine/);
  assert.equal(old.owed(), 1, "it is not done twice");
  const fresh = machine(dir, "new", "");
  const { code, out } = await fresh.cli("restore", file);
  assert.equal(code, 0, out);
  assert.equal(fresh.owed(), 1);

  assert.equal((await old.cli("move", "--undo")).code, 0);
  assert.match((await old.cli("pump")).out, /keeper: ok/);
});

test("whoever is at a message finishes it before the copy is made, and messages aside are not done", async (t) => {
  const { dir, old } = await lived(t);
  const go = join(old.own, "go");
  old.ask("slow", { file: join(old.own, "in.txt"), until: go });
  old.ask("next", { file: join(old.own, "in.txt") });
  const pump = old.cli("pump", "keeper", "--max", "1");
  for (const end = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 50))) {
    const bus = new Spool(join(old.root, "out", "bus.sqlite"));
    const busy = bus.atWork();
    bus.close();
    if (busy.length) break;
    assert.ok(Date.now() < end, "the worker never began");
  }
  const file = join(dir, "life.copy");
  old.heard("waiting for keeper to finish", () => writeFileSync(go, ""));
  const made = await old.cli("copy", file);
  writeFileSync(go, ""); // also when it did not wait: nobody is left behind
  assert.match(made.out, /waiting for keeper to finish/);
  await pump;
  const fresh = machine(dir, "new", "");
  const { out } = await fresh.cli("restore", file, "--queue", "aside");
  assert.match(out, /1 message\(s\) were waiting.*keeper 1.*now among the given-up ones/s);
  assert.equal(readFileSync(join(fresh.own, "slow.kept"), "utf8"), "A LETTER", "what was being done is done in the copy");
  assert.equal(fresh.owed(), 0);
});

test("of the copies in a folder the last ones stay, and nothing else is touched", async (t) => {
  const { dir, old } = await lived(t);
  const shelf = join(dir, "shelf");
  mkdirSync(shelf);
  for (const f of ["stem-cell-2026-01-01-0300.copy", "stem-cell-2026-01-02-0300.copy", "stem-cell-my-own.copy", "photo.jpg"]) writeFileSync(join(shelf, f), "x");
  const { out } = await old.cli("copy", shelf, "--keep", "2");
  assert.match(out, /1 older copy is deleted, the last 2 stay/);
  const left = readdirSync(shelf).sort();
  assert.deepEqual([left.length, left.includes("stem-cell-2026-01-01-0300.copy"), left.includes("stem-cell-my-own.copy"), left.includes("photo.jpg")], [4, false, true, true]);
});
