// `restore`: takes the life out of a copy (copy.ts) in, on this machine.
//
// What was here is put aside, into `before-<time>/`, and never deleted. What belongs to the machine stays: how it is
// started, the release it runs, the port of its pages. Files are named by their whole path in many places, in the queue
// and in what workers have kept, so the old folder is written as the new one everywhere.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { createGunzip } from "node:zlib";
import { LADDERS, Spool, copyStore, loadJson, migrate, openDatabase, replaceRows, saveJson, type Medium } from "@stem-cell/medium";
import type { Envelope } from "../../cell/src/envelope.js";
import { isTick } from "../../cell/src/pulse.js";
import type { Args } from "./args.js";
import { person } from "./ask.js";
import { ENV_FILE, GIVEN_ENV, INSTANCE, ROOT, VERSION } from "./context.js";
import { BUS, NOTE, STORES, filesIn, finished, forFile, partsOf, pause, when, type Note } from "./copy.js";
import { putIntoEnv } from "./env-file.js";
import { ended } from "./own-process.js";
import { unseal } from "./sealed.js";
import { tellTheRunning } from "./switch.js";

const OUT = join(INSTANCE, "out");
/** The life is laid out here first. It is on the same disk, so putting it in place is a matter of names. */
const FRESH = join(INSTANCE, ".restoring");
/** The lines of .env that a machine keeps: where its programs are, and the port that its units know. */
const MACHINES_ENV = ["PATH", "STEM_CELL_CONSOLE_PORT"];
/** By then every process that runs here has started anew, with the settings of the copy. */
const STARTED_MS = 10_000;
/** No setting and no record is as long as this. */
const TEXT_BYTES = 50e6;

const numbers = (version: string): number[] => version.split(/[.+-]/).slice(0, 3).map(Number);
function isOlder(a: string, b: string): boolean {
  const [x, y] = [numbers(a), numbers(b)];
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i]! < y[i]!;
}

async function unpack(read: (to: Writable) => Promise<void>): Promise<Note> {
  rmSync(FRESH, { recursive: true, force: true });
  mkdirSync(FRESH, { mode: 0o700 });
  const tar = spawn("tar", ["-xf", "-", "-C", FRESH, "--no-same-owner"], { stdio: ["pipe", "ignore", "pipe"] });
  let words = "";
  tar.stderr.on("data", (d) => (words += String(d)));
  tar.stdin.on("error", () => {});
  const gunzip = createGunzip();
  gunzip.pipe(tar.stdin);
  const [code] = await Promise.all([ended(tar), read(gunzip)]);
  if (code) throw new Error(`tar could not write everything: ${words.trim().slice(0, 400)}`);
  return loadJson<Note>(join(FRESH, NOTE), { version: "0.0.0", at: "", from: INSTANCE, moved: false, outside: [] });
}

/** The stores in the shape that this release knows, with the old folder of the instance written as this one. */
function readyStores(from: string): void {
  const [old, now] = [from, INSTANCE].map((p) => JSON.stringify(p).slice(1, -1)) as [string, string];
  for (const { file, label, ladder } of LADDERS) {
    const db = openDatabase(join(FRESH, "out", file));
    migrate(db, ladder, { label });
    const tables = db.prepare(`SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = 'body' WHERE m.type = 'table'`).all() as { name: string }[];
    if (from !== INSTANCE) for (const { name } of tables) db.prepare(`UPDATE ${name} SET body = replace(replace(body, ?, ?), ?, ?) WHERE instr(body, ?) > 0`).run(`${old}/`, `${now}/`, `${old}"`, `${now}"`, old);
    db.close();
  }
}

/** The same in every text. Byte by byte, so one in an old encoding stays what it is. */
function readyFiles(from: string): void {
  if (from === INSTANCE) return;
  const [old, now] = [from, INSTANCE].map((p) => Buffer.from(p).toString("latin1")) as [string, string];
  const whole = new RegExp(`${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[/"'\\s),:;\\]]|$)`, "g");
  for (const path of partsOf(FRESH).flatMap((p) => [...filesIn(FRESH, p)]).map((f) => join(FRESH, f))) {
    const { size, atime, mtime } = lstatSync(path);
    if (!lstatSync(path).isFile() || size > TEXT_BYTES) continue;
    const bytes = readFileSync(path);
    if (!bytes.includes(from) || bytes.includes(0)) continue;
    writeFileSync(path, bytes.toString("latin1").replace(whole, () => now), "latin1");
    utimesSync(path, atime, mtime); // the age of a file decides when it is cleaned away
  }
}

/** The secrets and switches of the copy, with what only this machine knows. */
function readyEnv(): void {
  const env = join(FRESH, ".env");
  const here = existsSync(ENV_FILE) ? parseEnv(readFileSync(ENV_FILE, "utf8")) : {};
  if (existsSync(env)) writeFileSync(env, readFileSync(env, "utf8").replace(new RegExp(`^(${MACHINES_ENV.join("|")})=.*\\n?`, "gm"), ""), { mode: 0o600 });
  for (const name of MACHINES_ENV) if (here[name] !== undefined) putIntoEnv(env, name, here[name]);
}

/** Puts this one's life aside and the fresh one in its place. When something goes wrong, everything is as it was. */
function change(aside: string): void {
  const undo: (() => void)[] = [];
  const put = (path: string, from: string, to: string): void => {
    mkdirSync(dirname(join(to, path)), { recursive: true });
    renameSync(join(from, path), join(to, path));
    undo.unshift(() => renameSync(join(to, path), join(from, path)));
  };
  try {
    mkdirSync(join(aside, "out"), { recursive: true, mode: 0o700 });
    for (const s of STORES) copyStore(join(OUT, s), join(aside, "out", s));
    for (const p of partsOf(INSTANCE)) put(p, INSTANCE, aside);
    for (const p of partsOf(FRESH)) put(p, FRESH, INSTANCE);
    // the queue is the last: with it come the messages
    for (const s of [...STORES].reverse()) {
      undo.unshift(() => replaceRows(join(OUT, s), join(aside, "out", s)));
      replaceRows(join(OUT, s), join(FRESH, "out", s));
    }
  } catch (e) {
    undo.forEach((step) => step());
    rmSync(aside, { recursive: true, force: true });
    throw e;
  }
}

const listed = (messages: { toCell: string }[]): string => {
  const by = new Map<string, number>();
  for (const { toCell } of messages) by.set(toCell, (by.get(toCell) ?? 0) + 1);
  return [...by].map(([cell, n]) => `${cell} ${n}`).join(", ");
};

export async function restore(m: Medium, args: Args): Promise<number> {
  const file = resolve(args.names[0] ?? "");
  const queue = args.text("queue");
  if (!args.names[0] || (queue !== undefined && queue !== "keep" && queue !== "aside")) throw new Error("stem-cell restore <copy> [--queue keep|aside]");
  if (!existsSync(file)) throw new Error(`there is no file ${file}`);
  const who = person();
  const password = process.env.STEM_CELL_COPY_PASSWORD ?? (await who?.secret("The password of this copy"));
  if (!password) throw new Error("a copy opens with its password, and nobody is here to type it: STEM_CELL_COPY_PASSWORD");

  const read = await unseal(file, password);
  process.once("exit", () => rmSync(FRESH, { recursive: true, force: true }));
  const note = await unpack(read);
  if (isOlder(VERSION, note.version)) throw new Error(`the copy was made by Stem Cell ${note.version}, and this is ${VERSION}. Install the newer one first`);
  if (INSTANCE === ROOT && existsSync(join(FRESH, "genome"))) throw new Error("this copy has workers of its own, and a checkout has no place for them. Name a folder for the instance: --instance <folder>");
  readyStores(note.from);
  readyFiles(note.from);
  readyEnv();
  saveJson(join(FRESH, "out", "copied.json"), { at: note.at });

  const fresh = new Spool(join(FRESH, "out", BUS));
  const waiting = fresh.owed().filter((o) => !isTick(JSON.parse(o.body) as Envelope));
  if (waiting.length && !note.moved) {
    const said = `${waiting.length} message(s) were waiting when this copy was made, on ${when(note.at)}: ${listed(waiting)}. The other machine may have done them since`;
    if (queue === undefined && !who) throw new Error(`${said}. Say what becomes of them here: --queue keep, or --queue aside`);
    who?.tell(`${said}.`);
    if (queue === "aside" || (queue === undefined && !(await who!.yes("Shall they be done here", false)))) {
      waiting.forEach((o) => fresh.bury(o.seq));
      console.log(`· ${waiting.length} message(s) were waiting in it, ${listed(waiting)}. They are now among the given-up ones, and nobody does them`);
    }
  }
  who?.leave();
  // so that nobody starts on it before every process here has the settings of the copy
  fresh.pause({ untilMs: Date.now() + 60_000, why: "another life is being put in place here" });
  fresh.close();

  const bus = new Spool(join(OUT, BUS));
  const resting = pause(bus, "another life is being put in place here");
  const aside = join(INSTANCE, `before-${forFile(new Date().toISOString())}`);
  try {
    if (existsSync(aside)) throw new Error(`${aside} is there already. Try again in a minute`);
    const busy = await finished(bus, m);
    if (busy.length) throw new Error(`${busy.join(", ")} did not finish, and nothing has changed here`);
    change(aside);
  } catch (e) {
    resting.over();
    throw e;
  }
  tellTheRunning();
  resting.until(STARTED_MS);
  bus.close();
  tell(note, aside);
  return 0;
}

function tell(note: Note, aside: string): void {
  console.log(`✅ the life of ${when(note.at)} is here. What was here before lies in ${aside}`);
  const missing = note.outside.filter((p) => !existsSync(p.replace(/^~/, homedir())));
  if (missing.length) console.log(`· its settings name these, and they are not on this machine:\n${missing.map((p) => `    ${p}`).join("\n")}`);
  // a process of its own: this one has read the settings that were here before
  const { status, stdout } = spawnSync(process.execPath, [...process.execArgv, join(ROOT, "scripts", "stem-cell.ts"), "health"], { encoding: "utf8", env: { ...GIVEN_ENV, STEM_CELL_INSTANCE: INSTANCE } });
  if (status === 0) console.log("· every worker that is on would work here");
  else console.log(`· this is still missing here (stem-cell health):\n${stdout.split("\n").filter((l) => /^\s*(❌|✗) (?!not healthy)/.test(l)).map((l) => `    ${l}`).join("\n")}`);
  if (!note.moved) console.log("· if the other machine still works, stop it there: both would answer the same people");
}
