#!/usr/bin/env tsx
// The second half of the installer. scripts/install.sh brought node and this package; this makes an install out of them,
// or brings the next version to one that is there.
//
//   npx tsx scripts/install.ts --target ~/stem-cell --package <tar.gz> --manifest <json> --key <pub> [--no-questions] [--no-start]
//
// A NEW INSTALL RUNS NOTHING THAT NOBODY ASKED FOR. The package holds more than thirty workers, and most of them need a
// permission, a password or an account. All are off until `stem-cell on <worker>`, but for the few that draw the pages
// and look after the rest. The jail is on wherever bubblewrap works. An install that is there keeps its own choices.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { saveJson } from "@stem-cell/medium";
import { LOCAL_CELL_CONFIG, LOCAL_ORGANISM_CONFIG } from "../cell/src/config.js";
import { canJail } from "../cell/src/sandbox.js";
import { easyPassword } from "./cli/ask.js";
import { putIntoEnv } from "./cli/env-file.js";
import { LandingStopped, land } from "./land.js";

/** On from the start: the pages, the place where questions to a person come, and two that look after the rest. */
const FIRST = ["dashboard", "runs-page", "cell-page", "human-inbox", "nurse", "spool-janitor"];
/** The shape of a small machine (scripts/systemd/README.md). The other units are written too, and stay off. */
const STARTED = ["stem-cell-console.service", "stem-cell-pump.service", "stem-cell-due.timer", "stem-cell-supervise.timer"];
const MARK = "# Written by the Stem Cell installer, and written again by the next one. For changes of your own: systemctl --user edit <unit>";

const say = (line: string): void => console.log(`· ${line}`);
const works = (command: string, ...args: string[]): boolean => spawnSync(command, args, { stdio: "ignore" }).status === 0;

/** `systemctl --user` needs to know where the user's bus is, and a shell opened by `su` does not say. */
function systemd(): ((...args: string[]) => ReturnType<typeof spawnSync>) | undefined {
  const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${userInfo().uid}`;
  const run = (...args: string[]) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", env: { ...process.env, XDG_RUNTIME_DIR: runtime } });
  return run("show-environment").status === 0 ? run : undefined;
}

const taken = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const probe = createServer().once("error", () => done(true)).once("listening", () => probe.close(() => done(false)));
    probe.listen(port, "127.0.0.1");
  });

async function freePort(from: number): Promise<number> {
  for (let port = from; port < from + 100; port++) if (!(await taken(port))) return port;
  return from;
}

async function newLife(state: string): Promise<void> {
  saveJson(join(state, LOCAL_ORGANISM_CONFIG), { enabled: false, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, sandbox: { mode: canJail() ? "bwrap" : "off" } });
  for (const name of FIRST) saveJson(join(state, LOCAL_CELL_CONFIG(name)), { enabled: true });
  const env = join(state, ".env");
  if (existsSync(env)) return;
  const notes = [
    "# The settings and the secrets of this machine. Only you can read this file. After a change: stem-cell reload",
    "# STEM_CELL_BUDGET: how many dollars all workers together may spend on models, from the first day on.",
    "# STEM_CELL_CONSOLE_PASSWORD: what the pages ask for in the browser. With it, their buttons work (STEM_CELL_CONSOLE_OPEN).",
  ];
  writeFileSync(env, `${notes.join("\n")}\n`, { mode: 0o600 });
  for (const [k, v] of Object.entries({ STEM_CELL_BUDGET: "5", STEM_CELL_CONSOLE_PORT: String(await freePort(8899)), STEM_CELL_CONSOLE_PASSWORD: easyPassword(), STEM_CELL_CONSOLE_OPEN: "1" })) putIntoEnv(env, k, v);
}

/**
 * Where the units find node and the tools of the models: what this shell knows now, and what an earlier one knew. The
 * folder for the user's own programs is there even when it does not exist yet, because the tools of the models go into it.
 */
function pathFor(target: string, before: string | undefined): string {
  const own = join(homedir(), ".local", "bin");
  const parts = [join(target, "node", "current", "bin"), ...(process.env.PATH ?? "").split(delimiter), ...(before ?? "").split(delimiter), own];
  return [...new Set(parts)].filter((p) => p.startsWith("/") && !p.startsWith(join(target, ".installing")) && (p === own || existsSync(p))).join(delimiter);
}

/** The first key is the only one this machine takes from then on. */
function checkKey(target: string, key: string): void {
  const known = join(target, "release.pub");
  if (existsSync(known) && readFileSync(known, "utf8").trim() !== readFileSync(key, "utf8").trim()) {
    throw new LandingStopped(`this package is signed with another key than the one this machine knows. If you know why, remove ${known} and run this again`);
  }
}

/** Units somebody wrote by hand stay as they are. */
function writeUnits(root: string, target: string, env: NodeJS.Dict<string>): { changed: boolean; foreign: string[] } {
  const from = join(root, "scripts", "systemd");
  const to = join(homedir(), ".config", "systemd", "user");
  mkdirSync(to, { recursive: true });
  const fill: Record<string, string> = { TARGET: target, PORT: env.STEM_CELL_CONSOLE_PORT ?? "8899", BUDGET: env.STEM_CELL_BUDGET ?? "5" };
  const foreign: string[] = [];
  let changed = false;
  for (const name of readdirSync(from).filter((f) => /\.(service|timer|target)$/.test(f))) {
    const path = join(to, name);
    const text = `${MARK}\n${readFileSync(join(from, name), "utf8").replace(/@(TARGET|PORT|BUDGET)@/g, (_, k: string) => fill[k]!)}`;
    const now = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    if (now === text) continue;
    if (now !== undefined && !now.startsWith(MARK)) foreign.push(name);
    else {
      writeFileSync(path, text);
      changed = true;
    }
  }
  return { changed, foreign };
}

const executable = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o755 });
};

/** Without systemd it is `stem-cell up` that looks at the time of that file (cli/up.ts). */
const reloadHook = (systemd: boolean): string => `#!/bin/sh
# Called when something changed for the processes that run: by a landing, and by the stem-cell command.
${systemd ? `[ -n "\${XDG_RUNTIME_DIR:-}" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"
systemctl --user --no-block try-restart 'stem-cell-*.service'` : `touch "$(dirname "$0")/out/reload-wanted"`}
`;

/**
 * Home is empty in the jail, so the way to the program is the real one and not the link `current`. Node 22 says at every
 * start that its SQLite is experimental; with that flag it does not, and neither do the processes that this one starts.
 */
const command = (target: string): string => `#!/bin/sh
# The stem-cell command of ${target}, written by the installer.
root=$(cd '${target}/current' && pwd -P) || exit 1
node='${target}/node/current/bin/node'
[ -x "$node" ] || node=node
export PATH="$PATH:${target}/node/current/bin"
export STEM_CELL_INSTANCE="\${STEM_CELL_INSTANCE:-${target}/state}"
exec "$node" --disable-warning=ExperimentalWarning --import "file://$root/node_modules/tsx/dist/loader.mjs" "$root/scripts/stem-cell.ts" "$@"
`;

async function answers(port: string): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    const up = await fetch(`http://127.0.0.1:${port}/_health`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
    if (up) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function somebodyIsThere(): boolean {
  try {
    closeSync(openSync("/dev/tty", "r"));
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const { values: o } = parseArgs({ options: { target: { type: "string" }, package: { type: "string" }, manifest: { type: "string" }, key: { type: "string" }, "no-questions": { type: "boolean" }, "no-start": { type: "boolean" } } });
  const need = (name: "target" | "package" | "manifest" | "key"): string => {
    const v = o[name];
    if (!v) throw new Error(`--${name} is required`);
    return resolve(v);
  };
  const [target, key] = [need("target"), need("key")];
  if (/['"\\$`\s%]/.test(target)) throw new Error(`${target}: a folder with spaces or quotes in its name does not work here`);
  const state = join(target, "state");
  const env = join(state, ".env");
  const fresh = !existsSync(join(target, "current"));
  const run = systemd();

  checkKey(target, key);
  if (!existsSync(join(state, "out"))) await newLife(state);
  if (!existsSync(join(state, "reload"))) executable(join(state, "reload"), reloadHook(run !== undefined));
  const settings = parseEnv(existsSync(env) ? readFileSync(env, "utf8") : "");
  putIntoEnv(env, "PATH", pathFor(target, settings.PATH));

  const release = land({ pkg: need("package"), manifestPath: need("manifest"), target, keyPath: key, brief: true });
  if (!existsSync(join(target, "release.pub"))) copyFileSync(key, join(target, "release.pub"));
  const cli = join(homedir(), ".local", "bin", "stem-cell");
  executable(cli, command(target));

  let up = false;
  if (run) {
    const { changed, foreign } = writeUnits(release, target, settings);
    if (foreign.length) say(`these units were written by hand and stay as they are: ${foreign.join(", ")}`);
    if (changed) run("daemon-reload");
    if (fresh && !o["no-start"]) {
      run("enable", "--now", ...STARTED);
      const lingers = (): boolean => spawnSync("loginctl", ["show-user", String(userInfo().uid), "-p", "Linger"], { encoding: "utf8" }).stdout?.trim() === "Linger=yes";
      if (!lingers() && !works("loginctl", "enable-linger")) say(`the workers stop when you log out, until this is done: sudo loginctl enable-linger ${userInfo().username}`);
    } else if (changed) run("--no-block", "try-restart", "stem-cell-*.service");
    up = !o["no-start"] && (await answers(settings.STEM_CELL_CONSOLE_PORT ?? "8899"));
  }

  const word = (process.env.PATH ?? "").split(delimiter).includes(dirname(cli)) ? "stem-cell" : cli;
  if (fresh && !o["no-questions"] && somebodyIsThere()) spawnSync(cli, ["setup"], { stdio: "inherit" });

  console.log(`\n${fresh ? "Stem Cell is installed" : "The new version is live"}${run ? "" : ", and nothing runs yet: this machine has no systemd for users"}`);
  if (up) console.log(`  pages      http://127.0.0.1:${settings.STEM_CELL_CONSOLE_PORT ?? "8899"}${settings.STEM_CELL_CONSOLE_PASSWORD ? `   any name, password ${fresh ? settings.STEM_CELL_CONSOLE_PASSWORD : `in ${env}`}` : ""}`);
  else if (run && !o["no-start"]) console.log("  pages      they do not answer yet: journalctl --user -u stem-cell-console");
  if (!run) console.log(`  start      ${word} up`);
  console.log(`  workers    ${word} workers`);
  if (fresh) console.log(`  questions  ${word} setup`);
  if (fresh && !canJail()) console.log("  jail       off, because bubblewrap does not work here. With it a worker cannot touch your files: sudo apt install bubblewrap, then stem-cell setup");
  if (userInfo().uid === 0) console.log("  you are root, and so are the workers. A user of their own is safer");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: unknown) => {
    console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
