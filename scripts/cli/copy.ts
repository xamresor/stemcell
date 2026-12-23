// `copy` and `move`: everything this instance knows, in one file that opens with a password (sealed.ts). `restore`
// takes it in on another machine (restore.ts).
//
// While the file is made the workers rest: nobody takes a message, and whoever is at one finishes it. So nothing is half
// done in it. After a `move` they rest here for ever, because two machines with one memory answer the same people twice.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { createGzip } from "node:zlib";
import { LADDERS, Spool, copyStore, loadJson, saveJson, takeLock, type Medium } from "@stem-cell/medium";
import type { Args } from "./args.js";
import { easyPassword, person } from "./ask.js";
import { ENV_FILE, INSTANCE, ROOT, VERSION } from "./context.js";
import { ended } from "./own-process.js";
import { seal } from "./sealed.js";

/** A little more than the longest answer of a model. */
const FINISH_MS = 200_000;
/** The pause is renewed for as long as it is needed. When this process dies, the workers go on after this time. */
const PAUSE_MS = 120_000;
const LEAST_CHARS = 10;
const NAME = /^stem-cell-\d{4}-\d\d-\d\d-\d{4}\.copy$/;

const OUT = join(INSTANCE, "out");
export const BUS = "bus.sqlite";
/** The queue is first: what gets done while the others are read is then still owed in the copy, and not lost. */
export const STORES = [BUS, ...LADDERS.map((l) => l.file).filter((f) => f !== BUS)];
/** Where the stores lie until they are in the file. */
const STAGE = join(OUT, ".copying");

/** What a copy says about itself, in a file of its own. */
export const NOTE = "copy.json";
export interface Note {
  /** the release that made it. An older one cannot read its stores */
  version: string;
  at: string;
  /** the folder of the instance there: many files are named by their whole path */
  from: string;
  /** nobody works there any more, so what was waiting is to be done here */
  moved: boolean;
  /** what the settings name that lies outside of the instance, so it is not in the copy */
  outside: string[];
}

/** What belongs to a machine and not to the life on it: how it is started, the release it runs, who beats there now. */
const MACHINES = /^(reload|landings\.jsonl|copy\.json|\.restoring|before-[\d-]+|out\/(pin\.json|heartbeat|sockets|reload-wanted|\.copying[^/]*))$/;

/** The files and folders of a life, without the stores. Of a checkout only what is not the checkout itself. */
export function partsOf(instance: string): string[] {
  const top = instance === ROOT ? [".env", "runs"].filter((n) => existsSync(join(instance, n))) : readdirSync(instance).filter((n) => n !== "out");
  const out = existsSync(join(instance, "out")) ? readdirSync(join(instance, "out")).map((n) => join("out", n)) : [];
  return [...top, ...out].filter((p) => !MACHINES.test(p) && !STORES.some((s) => p === join("out", s) || p.startsWith(`${join("out", s)}-`)));
}

/** Every file in it, a link as a link, and the folders that are empty. A socket is nothing to keep. */
export function* filesIn(instance: string, path: string): Generator<string> {
  if (!statSync(join(instance, path), { throwIfNoEntry: false })?.isDirectory()) return void (yield path);
  const entries = readdirSync(join(instance, path), { withFileTypes: true });
  if (!entries.length) yield path;
  for (const e of entries) {
    if (e.isDirectory()) yield* filesIn(instance, join(path, e.name));
    else if (e.isFile() || e.isSymbolicLink()) yield join(path, e.name);
  }
}

/** A worker may have a store of its own. */
function isStore(path: string): boolean {
  if (!/\.(sqlite3?|db)$/.test(path)) return false;
  const [file, first] = [openSync(path, "r"), Buffer.alloc(16)];
  readSync(file, first, 0, 16, 0);
  closeSync(file);
  return first.toString("latin1") === "SQLite format 3\0";
}

export interface Pause {
  over(): void;
  /** it ends by itself after this time, whatever becomes of this process */
  until(ms: number): void;
  forever(why: string): void;
}

/** Nobody takes a message until it is over, or this process is gone. */
export function pause(bus: Spool, why: string): Pause {
  const rest = (): void => bus.pause({ untilMs: Date.now() + PAUSE_MS, why });
  rest();
  const again = setInterval(rest, PAUSE_MS / 4);
  const over = (): void => {
    stop();
    bus.pause();
  };
  const stop = (): void => {
    clearInterval(again);
    process.off("exit", over);
  };
  process.once("exit", over);
  const leave = (untilMs: number, words = why): void => {
    stop();
    bus.pause({ untilMs, why: words });
  };
  return { over, until: (ms) => leave(Date.now() + ms), forever: (words) => leave(Number.MAX_SAFE_INTEGER, words) };
}

/** Waits for those who are at a message, and says who still is after all that time. */
export async function finished(bus: Spool, m: Medium): Promise<string[]> {
  let said = false;
  for (const until = m.clock.now() + FINISH_MS; ; await m.clock.sleep(200)) {
    const busy = bus.atWork();
    if (!busy.length || m.clock.now() > until) return busy;
    if (!said) console.log(`· waiting for ${busy.join(", ")} to finish`);
    said = true;
  }
}

/** 2026-12-23 16:12, as the clock on the wall shows it */
export const when = (iso: string): string => new Date(iso).toLocaleString("sv").slice(0, 16);
export const forFile = (iso: string): string => when(iso).replace(" ", "-").replace(":", "");

async function passwordFor(): Promise<string> {
  const given = process.env.STEM_CELL_COPY_PASSWORD;
  if (given !== undefined) {
    if (given.length < LEAST_CHARS) throw new Error(`STEM_CELL_COPY_PASSWORD is shorter than ${LEAST_CHARS} characters`);
    return given;
  }
  const who = person();
  if (!who) throw new Error("a copy opens with a password, and nobody is here to type one. For a timer: stem-cell secret STEM_CELL_COPY_PASSWORD");
  who.tell("The copy holds the passwords of this machine and the letters of others, so it opens with a password only.");
  for (;;) {
    const typed = await who.secret("Password, or Enter for one that is made now");
    if (typed && typed.length < LEAST_CHARS) who.tell(`At least ${LEAST_CHARS} characters.`);
    else if (typed && typed !== (await who.secret("The same again"))) who.tell("These were two different ones.");
    else {
      const password = typed || easyPassword();
      if (!typed) who.tell(`The password is  ${password}  Write it down: without it nobody can open the copy, not even you.`);
      who.leave();
      return password;
    }
  }
}

function placeFor(where: string | undefined, at: string): string {
  const path = resolve(where ?? homedir());
  const file = statSync(path, { throwIfNoEntry: false })?.isDirectory() ? join(path, `stem-cell-${forFile(at)}.copy`) : path;
  if (existsSync(file)) throw new Error(`${file} is there already`);
  if (!existsSync(dirname(file))) throw new Error(`there is no folder ${dirname(file)}`);
  if (INSTANCE !== ROOT && file.startsWith(`${INSTANCE}${sep}`)) throw new Error(`${file} would lie inside of what it is a copy of. Name another folder, or better another disk`);
  return file;
}

/** What every Linux has does not have to be told. */
const SYSTEM = /^\/(usr|bin|sbin|lib|dev|etc|proc|sys|run)\//;

/** Files and folders that the settings name and that lie somewhere else on this machine. */
function outside(): string[] {
  const found = new Set<string>();
  const look = (v: unknown): void => {
    if (typeof v === "object" && v !== null) Object.values(v).forEach(look);
    if (typeof v !== "string" || !/^~?\/./.test(v) || SYSTEM.test(v)) return;
    const path = resolve(v.replace(/^~/, homedir()));
    if (existsSync(path) && ![INSTANCE, ROOT].some((r) => `${path}${sep}`.startsWith(`${r}${sep}`))) found.add(v);
  };
  if (existsSync(join(OUT, "config"))) for (const f of filesIn(INSTANCE, join("out", "config"))) if (f.endsWith(".json")) look(loadJson<unknown>(join(INSTANCE, f), {}));
  if (existsSync(ENV_FILE)) for (const [name, v] of Object.entries(parseEnv(readFileSync(ENV_FILE, "utf8")))) if (name !== "PATH") look(v);
  return [...found].sort();
}

/** tar, gzip and the cipher in one go: nothing readable is written to the disk on the way. */
async function pack(staged: string[], files: string[], to: string, password: string): Promise<void> {
  const dotted = (names: string[]): string[] => names.map((n) => `./${n}`); // a name that begins with a dash is not an option
  const tar = spawn("tar", ["-cf", "-", "-C", STAGE, ...dotted(staged), "-C", INSTANCE, "--null", "-T", "-"]);
  let words = "";
  tar.stderr.on("data", (d) => (words += String(d)));
  tar.stdin.on("error", () => {});
  tar.stdin.end(dotted(files).join("\0"));
  const [code] = await Promise.all([ended(tar), seal(to, password, tar.stdout.pipe(createGzip()))]);
  // somebody who did not finish in time may still have been writing
  const only = words.split("\n").every((l) => !l.trim() || /changed as we read it|removed before we read it|exit status|previous errors/i.test(l));
  if (code && !only) throw new Error(`tar could not read everything: ${words.trim().slice(0, 400)}`);
}

export const copy = (m: Medium, args: Args): Promise<number> => takeAlong(m, args, false);

export async function move(m: Medium, args: Args): Promise<number> {
  if (!args.has("undo")) return takeAlong(m, args, true);
  const bus = new Spool(join(OUT, BUS));
  bus.pause();
  bus.close();
  console.log("✅ the workers work here again. If the other machine works too, stop it: both would answer the same people");
  return 0;
}

async function takeAlong(m: Medium, args: Args, moving: boolean): Promise<number> {
  const note: Note = { version: VERSION, at: new Date(m.clock.now()).toISOString(), from: INSTANCE, moved: moving, outside: outside() };
  const file = placeFor(args.names[0], note.at);
  const keep = args.number("keep");
  if (keep !== undefined && !NAME.test(basename(file))) throw new Error("--keep counts the copies in a folder: name the folder and not a file");
  const letGo = takeLock(`${STAGE}.lock`);
  if (!letGo) throw new Error("another copy is being made right now");
  const password = await passwordFor();

  const bus = new Spool(join(OUT, BUS));
  const resting = pause(bus, moving ? "this Stem Cell is moving to another machine" : "a copy is being made, and work goes on in a moment");
  const part = `${file}.part`;
  const clean = (): void => [STAGE, part].forEach((p) => rmSync(p, { recursive: true, force: true }));
  process.once("exit", clean);
  try {
    const busy = await finished(bus, m);
    if (busy.length && moving) throw new Error(`${busy.join(", ")} did not finish in ${FINISH_MS / 1000} seconds, and what is half done would be done on both machines. Nothing has moved`);
    clean();
    const stage = (path: string): void => {
      mkdirSync(dirname(join(STAGE, path)), { recursive: true, mode: 0o700 });
      copyStore(join(INSTANCE, path), join(STAGE, path));
    };
    STORES.forEach((s) => stage(join("out", s)));
    saveJson(join(STAGE, NOTE), note);
    const files = partsOf(INSTANCE).flatMap((p) => [...filesIn(INSTANCE, p)]).filter((f) => !/\.(sqlite3?|db)-(wal|shm|journal)$/.test(f));
    const own = new Set(files.filter((f) => isStore(join(INSTANCE, f))));
    own.forEach(stage);
    await pack([NOTE, ...STORES.map((s) => join("out", s)), ...own], files.filter((f) => !own.has(f)), part, password);
    renameSync(part, file);
    if (moving) resting.forever(`this Stem Cell has moved to another machine on ${when(note.at)}. If it does not work there: stem-cell move --undo`);
    saveJson(join(OUT, "copied.json"), { at: note.at });
    tell(file, note, busy);
    if (keep) forgetOld(dirname(file), Math.max(1, keep));
  } finally {
    clean();
    process.off("exit", clean);
    if (!moving || !existsSync(file)) resting.over();
    letGo();
    bus.close();
  }
  return 0;
}

function tell(file: string, note: Note, busy: string[]): void {
  console.log(`✅ ${file} · ${(statSync(file).size / 1e6).toFixed(1)} MB`);
  if (busy.length) console.log(`· ${busy.join(", ")} did not finish in time. What it was doing is done again from this copy`);
  if (note.outside.length) console.log(`· not in it, because it lies outside of Stem Cell:\n${note.outside.map((p) => `    ${p}`).join("\n")}`);
  if (note.moved) console.log("· nobody works here any more, and nothing was deleted. If it does not work there: stem-cell move --undo");
  console.log(`· on the other machine, where Stem Cell is installed: stem-cell restore <this file>`);
}

/** Only files with the name that a copy gets by itself. */
function forgetOld(folder: string, keep: number): void {
  const old = readdirSync(folder).filter((f) => NAME.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(folder, f));
  if (old.length) console.log(`· ${old.length} older ${old.length === 1 ? "copy is" : "copies are"} deleted, the last ${keep} stay`);
}
