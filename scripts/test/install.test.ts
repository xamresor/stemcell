// One command for a new machine: the shell half with a package of three files and a small web server of our own, and the
// half that makes an install, in a home folder of its own with a systemd that only writes down what it is asked.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hashFile, signManifest, type LandingManifest } from "../../cell/src/landing.js";
import { installer } from "../pack.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEMPLATE = readFileSync(join(ROOT, "scripts", "install.sh"), "utf8");
const keyPair = () => {
  const k = generateKeyPairSync("ed25519");
  return { priv: k.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), pub: k.publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const KEYS = keyPair();
type T = { after(fn: () => void): void };
const noFetch = !["curl", "wget"].some((p) => spawnSync(p, ["--version"]).status === 0) && "neither curl nor wget on this machine";

function folder(t: T): string {
  const dir = mkdtempSync(join(tmpdir(), "sc-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode) chmodSync(path, mode);
}

/** A package of these files, with its signed manifest beside it. */
function pack(dir: string, version: string, files: Record<string, string>, keys = KEYS): { tarball: string; manifest: string } {
  const tree = join(dir, `tree-${version}`);
  for (const [path, text] of Object.entries(files)) put(join(tree, path), text);
  const plain: LandingManifest = {
    landing_contract: 1, id: "tiny", version, built_at: "2026-12-23T00:00:00.000Z", commands: { health: "true" }, requires: {},
    contents: Object.keys(files).map((path) => ({ path, ...hashFile(join(tree, path)) })),
  };
  const [tarball, manifest] = [join(dir, `stem-cell-${version}.tar.gz`), join(dir, `landing-${version}.json`)];
  writeFileSync(manifest, JSON.stringify(signManifest(plain, keys.priv)));
  assert.equal(spawnSync("tar", ["-czf", tarball, "-C", tree, "."]).status, 0);
  return { tarball, manifest };
}

const run = (command: string, args: string[], env: Record<string, string | undefined>): Promise<{ code: number | null; out: string }> =>
  new Promise((done) => {
    let out = "";
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: 40_000 });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => done({ code, out }));
  });

// ---- the shell half ----

async function shop(t: T) {
  const base = folder(t);
  // `npm ci` brings nothing for an empty lockfile, so tsx is found where node looks next: in a folder above
  symlinkSync(join(ROOT, "node_modules"), join(base, "node_modules"));
  const files = join(base, "files");
  mkdirSync(files);
  const { tarball, manifest } = pack(files, "9.0.0", {
    "package.json": JSON.stringify({ name: "tiny", version: "9.0.0" }),
    "package-lock.json": JSON.stringify({ name: "tiny", version: "9.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "tiny", version: "9.0.0" } } }),
    "scripts/install.ts": 'import { readFileSync } from "node:fs";\nconst a = process.argv.slice(2);\nconsole.log("GOT " + a.join(" ") + " KEY " + readFileSync(a[a.indexOf("--key") + 1]!, "utf8").includes("PUBLIC KEY"));\n',
  });
  const server: Server = createServer((req, res) => {
    const path = join(files, req.url!.slice(1));
    if (existsSync(path)) res.end(readFileSync(path));
    else res.writeHead(404).end();
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => server.close());
  const from = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const script = join(base, "install.sh");
  writeFileSync(script, installer(TEMPLATE, { version: "9.0.0", tarball, manifest, publicKey: KEYS.pub, repository: "https://example.com/x", from }));
  const home = join(base, "home");
  mkdirSync(home);
  const { STEM_CELL_HOME: _h, STEM_CELL_FROM: _f, ...env } = process.env;
  return { tarball, home, sh: (args: string[] = [], more: Record<string, string> = {}) => run("sh", [script, ...args], { ...env, HOME: home, npm_config_offline: "true", ...more }) };
}

test("the one command fetches the package, compares it and hands over to the code inside it", { skip: noFetch }, async (t) => {
  const s = await shop(t);
  const r = await s.sh(["--no-start"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`GOT --target ${s.home}/stem-cell --package \\S+ --manifest \\S+ --key \\S+ --no-start KEY true`));
  assert.deepEqual(readdirSync(join(s.home, "stem-cell")), [], "what was needed on the way is gone");
});

test("a file changed on the way, and a folder that holds something else, stop it before anything is installed", { skip: noFetch }, async (t) => {
  const s = await shop(t);
  put(join(s.home, "photos", "cat.jpg"), "a cat");
  const other = await s.sh([], { STEM_CELL_HOME: join(s.home, "photos") });
  assert.equal(other.code, 1);
  assert.match(other.out, /photos holds something else/);
  assert.deepEqual(readdirSync(join(s.home, "photos")), ["cat.jpg"]);

  writeFileSync(s.tarball, "somebody else's bytes");
  const broken = await s.sh();
  assert.equal(broken.code, 1);
  assert.match(broken.out, /is not the file this installer was made for/);
  assert.ok(!broken.out.includes("GOT"));
});

test("the installer knows its own package: both sums, the key, and the address with this version in it", (t) => {
  const dir = folder(t);
  const p = pack(dir, "9.0.0", { "a.txt": "a" });
  const o = { version: "9.0.0", ...p, publicKey: KEYS.pub, repository: "https://example.com/x" };
  const text = installer(TEMPLATE, o);
  assert.ok(!/@[A-Z_]+@/.test(text), "nothing is left to fill in");
  for (const f of [p.tarball, p.manifest]) assert.ok(text.includes(hashFile(f).sha256));
  assert.match(text, /curl -fsSL https:\/\/example\.com\/x\/releases\/latest\/download\/install\.sh \| sh/);
  assert.match(text, /STEM_CELL_FROM:-https:\/\/example\.com\/x\/releases\/download\/v9\.0\.0\}/);
  assert.equal(spawnSync("sh", ["-n"], { input: text }).status, 0);
  assert.throws(() => installer(TEMPLATE, { ...o, version: "9'; rm -rf ~; '" }), /cannot stand in a shell script/);
});

// ---- the half that makes an install ----

function machine(t: T, o: { systemd?: boolean; jail?: boolean } = {}) {
  const base = folder(t);
  const [home, bin, log] = [join(base, "home"), join(base, "bin"), join(base, "asked.log")];
  const target = join(home, "stem-cell");
  const noted = (name: string, code: string): void => put(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${code}\n`, 0o755);
  noted("systemctl", o.systemd === false ? "exit 1" : "exit 0");
  noted("loginctl", 'case "$1" in show-user) echo Linger=no ;; esac');
  noted("bwrap", o.jail === false ? "exit 1" : "exit 0");
  mkdirSync(home, { recursive: true });
  const units = Object.fromEntries(readdirSync(join(ROOT, "scripts", "systemd")).filter((f) => f.startsWith("stem-cell")).map((f) => [`scripts/systemd/${f}`, readFileSync(join(ROOT, "scripts", "systemd", f), "utf8")]));
  const install = async (version: string, more: { keys?: typeof KEYS; files?: Record<string, string>; args?: string[]; path?: string } = {}) => {
    const { tarball, manifest } = pack(base, version, { "a.txt": version, ...units, ...more.files }, more.keys);
    const key = join(base, "key.pub");
    writeFileSync(key, (more.keys ?? KEYS).pub);
    rmSync(log, { force: true });
    const args = ["--import", "tsx", join(ROOT, "scripts", "install.ts"), "--target", target, "--package", tarball, "--manifest", manifest, "--key", key, "--no-questions", ...(more.args ?? [])];
    const r = await run(process.execPath, args, { HOME: home, PATH: more.path ?? `${bin}:${process.env.PATH}`, XDG_RUNTIME_DIR: join(base, "run") });
    return { ...r, asked: existsSync(log) ? readFileSync(log, "utf8") : "" };
  };
  const read = (...p: string[]): string => readFileSync(join(target, ...p), "utf8");
  return { base, bin, home, target, install, read, unit: (name: string) => join(home, ".config", "systemd", "user", name) };
}

test("a new machine gets everything switched off but the pages, a password, the jail, and its units", async (t) => {
  const m = machine(t);
  const r = await m.install("1.0.0", { args: ["--no-start"] });
  assert.equal(r.code, 0, r.out);
  assert.equal(m.read("current", "a.txt"), "1.0.0");

  const organism = JSON.parse(m.read("state", "out", "config", "organism.json")) as Record<string, unknown>;
  assert.deepEqual([organism.enabled, organism.sandbox], [false, { mode: "bwrap" }]);
  assert.deepEqual(readdirSync(join(m.target, "state", "out", "config", "cells")).sort(), ["cell-page.json", "dashboard.json", "human-inbox.json", "nurse.json", "runs-page.json", "spool-janitor.json"]);
  const env = m.read("state", ".env");
  assert.match(env, /^STEM_CELL_BUDGET=5$/m);
  const password = /^STEM_CELL_CONSOLE_PASSWORD=([a-z2-9]{16})$/m.exec(env)?.[1];
  assert.ok(password);
  assert.equal(statSync(join(m.target, "state", ".env")).mode & 0o777, 0o600);
  assert.match(env, new RegExp(`^PATH=${m.target}/node/current/bin|^PATH=.*${m.bin}`, "m"));

  const pump = readFileSync(m.unit("stem-cell-pump.service"), "utf8");
  assert.ok(!/@[A-Z]+@/.test(pump), "nothing is left to fill in");
  assert.ok(pump.includes(`WorkingDirectory=${m.target}/current`));
  assert.ok(!/enable --now/.test(r.asked), "--no-start");
  const command = join(m.home, ".local", "bin", "stem-cell");
  assert.equal(spawnSync("sh", ["-n", command]).status, 0);
  assert.ok(statSync(command).mode & 0o100);
});

test("it starts the console, the queue and the clocks, and says where the pages are", async (t) => {
  const m = machine(t);
  const pages = createServer((_q, s) => s.end("ok"));
  await new Promise<void>((up) => pages.listen(0, "127.0.0.1", up));
  t.after(() => pages.close());
  const { port } = pages.address() as AddressInfo;
  // an owner's own settings, from an earlier life of this machine, are kept as they are
  put(join(m.target, "state", ".env"), `STEM_CELL_CONSOLE_PORT=${port}\nSTEM_CELL_CONSOLE_PASSWORD=mine\n`);
  const r = await m.install("1.0.0");
  assert.equal(r.code, 0, r.out);
  assert.match(r.asked, /systemctl --user enable --now stem-cell-console\.service stem-cell-pump\.service stem-cell-due\.timer stem-cell-supervise\.timer/);
  assert.match(r.asked, /loginctl enable-linger/);
  assert.ok(r.out.includes(`http://127.0.0.1:${port}   any name, password mine`), r.out);
});

test("the next version keeps what the owner chose and wrote, and a package signed by somebody else is refused", async (t) => {
  const m = machine(t);
  await m.install("1.0.0", { args: ["--no-start"] });
  const config = join(m.target, "state", "out", "config", "organism.json");
  writeFileSync(config, JSON.stringify({ enabled: false, mine: true }));
  const env = m.read("state", ".env");
  writeFileSync(m.unit("stem-cell-view.service"), "[Service]\nExecStart=/my/own\n");

  const stranger = await m.install("1.0.1", { keys: keyPair(), args: ["--no-start"] });
  assert.equal(stranger.code, 1);
  assert.match(stranger.out, /signed with another key than the one this machine knows/);
  assert.equal(m.read("current", "a.txt"), "1.0.0");

  const changed = { "scripts/systemd/stem-cell-pump.service": `${readFileSync(join(ROOT, "scripts", "systemd", "stem-cell-pump.service"), "utf8")}# new\n` };
  const next = await m.install("1.1.0", { files: changed, args: ["--no-start"] });
  assert.equal(next.code, 0, next.out);
  assert.equal(m.read("current", "a.txt"), "1.1.0");
  assert.equal(readFileSync(config, "utf8"), JSON.stringify({ enabled: false, mine: true }));
  assert.equal(m.read("state", ".env"), env);
  assert.match(next.out, /written by hand and stay as they are: stem-cell-view\.service/);
  assert.equal(readFileSync(m.unit("stem-cell-view.service"), "utf8"), "[Service]\nExecStart=/my/own\n");
  assert.match(readFileSync(m.unit("stem-cell-pump.service"), "utf8"), /# new\n$/);
  assert.match(next.asked, /daemon-reload[\s\S]*try-restart/);
});

test("a tool that an earlier shell knew stays findable for the workers, and the folder of this download does not", async (t) => {
  const m = machine(t);
  const tools = join(m.home, "tools");
  mkdirSync(tools);
  const path = `${m.bin}:${process.env.PATH}`;
  await m.install("1.0.0", { args: ["--no-start"], path: `${tools}:${path}` });
  mkdirSync(join(m.target, ".installing.x", "node", "bin"), { recursive: true });
  await m.install("1.0.1", { args: ["--no-start"], path: `${join(m.target, ".installing.x", "node", "bin")}:${path}` });
  const kept = /^PATH=(.*)$/m.exec(m.read("state", ".env"))![1]!;
  assert.ok(kept.includes(tools));
  assert.ok(!kept.includes(".installing"));
});

test("without systemd and without bubblewrap it says so, and how to start", async (t) => {
  const m = machine(t, { systemd: false, jail: false });
  const r = await m.install("1.0.0");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /nothing runs yet: this machine has no systemd for users/);
  assert.match(r.out, /start +\S*stem-cell up/);
  assert.match(r.out, /jail +off, because bubblewrap does not work here/);
  assert.deepEqual((JSON.parse(m.read("state", "out", "config", "organism.json")) as { sandbox: unknown }).sandbox, { mode: "off" });
  assert.ok(!existsSync(m.unit("stem-cell-pump.service")));
  assert.equal(spawnSync(join(m.target, "state", "reload")).status, 0);
  assert.ok(existsSync(join(m.target, "state", "out", "reload-wanted")), "`stem-cell up` looks at this one");
});
