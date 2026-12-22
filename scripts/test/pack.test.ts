// What goes into a package, and what the target is told to do with it.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { filesToPack, installCommand } from "../pack.js";
import { scratchProject } from "../vendor.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// a landed release runs its own tests, and a bare machine has no git: there is nothing to pack there either
const skip = spawnSync("git", ["--version"]).status === 0 ? false : "no git here";

function checkout(t: { after(fn: () => void): void }, files: string[]) {
  const root = mkdtempSync(join(tmpdir(), "sc-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path);
  };
  const git = (...args: string[]): void => assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
  git("init", "-q");
  files.forEach(write);
  git("add", "-A", "-f");
  return { root, write, git };
}

test("the package is what git tracks, minus what belongs to a machine", { skip }, (t) => {
  const c = checkout(t, ["package.json", "package-lock.json", "genome/a/cell.toml", ".env", "genome/a/.env.local", "out/bus.sqlite", "x.sqlite-wal", "harness/seed/runs/1/log", "node_modules/x/y.js"]);
  assert.deepEqual(filesToPack(c.root), ["genome/a/cell.toml", "package-lock.json", "package.json"]);
});

test("a file git does not know stops the build, and an ignored one does not", { skip }, (t) => {
  const c = checkout(t, ["package.json", ".gitignore"]);
  writeFileSync(join(c.root, ".gitignore"), "ignored.json\n");
  c.write("ignored.json");
  assert.deepEqual(filesToPack(c.root), [".gitignore", "package.json"]);
  c.write("genome/mail/credentials.json");
  assert.throws(() => filesToPack(c.root), /genome\/mail\/credentials\.json/);
  assert.ok(filesToPack(c.root, { includeUntracked: true }).includes("genome/mail/credentials.json"));
});

test("a file deleted but not committed yet is simply not in the package", { skip }, (t) => {
  const c = checkout(t, ["package.json", "VERSION"]);
  rmSync(join(c.root, "VERSION"));
  assert.deepEqual(filesToPack(c.root), ["package.json"]);
});

test("a tracked link is refused here, because the landing would refuse it there", { skip }, (t) => {
  const c = checkout(t, ["package.json"]);
  symlinkSync("package.json", join(c.root, "alias.json"));
  c.git("add", "-A");
  assert.throws(() => filesToPack(c.root), /these are links: alias\.json/);
});

test("--vendor carries the cache's content, not npm's logs, and says when there is no cache", { skip }, (t) => {
  const c = checkout(t, ["package.json", ".gitignore"]);
  writeFileSync(join(c.root, ".gitignore"), "vendor/\n");
  assert.throws(() => filesToPack(c.root, { vendored: true }), /needs the cache first/);
  c.write("vendor/npm-cache/_cacache/content-v2/aa/bb");
  c.write("vendor/npm-cache/_logs/today.log");
  assert.deepEqual(filesToPack(c.root, { vendored: true }).filter((f) => f.startsWith("vendor")), ["vendor/npm-cache/_cacache/content-v2/aa/bb"]);
});

test("outside a checkout it says so instead of packing an empty release", { skip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sc-nogit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => filesToPack(dir), /built from a git checkout/);
});

test("the target installs from the lockfile, and the lockfile covers every workspace", () => {
  assert.match(installCommand(false), /^npm ci /);
  assert.match(installCommand(true), /^npm ci --offline --cache vendor\/npm-cache /);
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as { packages: Record<string, unknown> };
  // `npm ci` fails on the target when a worker was added without `npm install` here
  for (const name of readdirSync(join(ROOT, "genome"))) if (existsSync(join(ROOT, "genome", name, "package.json"))) assert.ok(`genome/${name}` in lock.packages, `genome/${name} is not in package-lock.json — run npm install`);
});

test("vendoring starts from the same lockfile and touches nothing in the checkout", (t) => {
  const dir = scratchProject(ROOT);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readFileSync(join(dir, "package-lock.json"), "utf8"), readFileSync(join(ROOT, "package-lock.json"), "utf8"));
  assert.ok(existsSync(join(dir, "genome", "crm-view", "package.json")));
  assert.equal(existsSync(join(dir, "genome", "crm-view", "cell.toml")), false);
});
