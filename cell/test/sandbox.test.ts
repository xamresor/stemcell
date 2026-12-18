// The sandbox: a cell process that the operating system, not our own check, keeps inside its lane.
//
// Why (2026-12-17). The boot gate refuses a cell whose declared effects the machine did not grant — but a
// step is still a process with the owner's rights, and nothing below our code stopped it from writing into
// another cell's folder or calling out. Under `sandbox.mode = "bwrap"` every cell process runs in a
// bubblewrap jail: the system read-only, its own folders writable, other cells' folders read-only, and no
// network at all for a cell the deployment lists as offline. Measured on the owner's laptop the same day:
// systemd's ProtectSystem/ProtectHome are silently ignored in user units there, bubblewrap is not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bwrapArgs, loadSandboxPolicy, dropForeignSecrets } from "../src/sandbox.js";

const base = { cell: "lead-triage", root: "/srv/sc/current", instance: "/srv/sc/state", home: "/home/owner", exists: () => true };

/** the path a flag pair binds, in order: ["--bind", "/a", "/a", ...] → [["--bind", "/a"], ...] */
function binds(args: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "--bind" || args[i] === "--ro-bind" || args[i] === "--bind-try" || args[i] === "--ro-bind-try") out.push([args[i]!, args[i + 1]!]);
  return out;
}
const lastBindFor = (args: string[], path: string) => binds(args).filter(([, p]) => p === path).at(-1)?.[0];

test("the system is read-only, the shared stores writable, other cells read-only, its own folders writable", () => {
  const a = bwrapArgs({ ...base, needsModel: false, offline: false, extraWritable: [] });
  assert.equal(lastBindFor(a, "/"), "--ro-bind");
  assert.equal(lastBindFor(a, "/srv/sc/state/out"), "--bind", "queue, journal and ledger live here");
  assert.equal(lastBindFor(a, "/srv/sc/state/out/cells"), "--ro-bind");
  assert.equal(lastBindFor(a, "/srv/sc/state/out/config"), "--ro-bind", "a cell cannot grant itself anything");
  assert.equal(lastBindFor(a, "/srv/sc/state/out/cells/lead-triage"), "--bind");
  assert.equal(lastBindFor(a, "/srv/sc/state/runs/lead-triage"), "--bind");
  // order matters in bubblewrap: the narrower bind must come after the wider one
  const pos = (p: string) => binds(a).findIndex(([, x]) => x === p);
  assert.ok(pos("/srv/sc/state/out") < pos("/srv/sc/state/out/cells"));
  assert.ok(pos("/srv/sc/state/out/cells") < pos("/srv/sc/state/out/cells/lead-triage"));
});

test("offline means no network namespace at all; otherwise the network is left alone", () => {
  assert.ok(bwrapArgs({ ...base, needsModel: false, offline: true, extraWritable: [] }).includes("--unshare-net"));
  assert.ok(!bwrapArgs({ ...base, needsModel: false, offline: false, extraWritable: [] }).includes("--unshare-net"));
});

test("a cell that calls the model may write where the model's command-line tool keeps its state, and nowhere else in home", () => {
  const a = bwrapArgs({ ...base, needsModel: true, offline: false, extraWritable: [] });
  assert.equal(lastBindFor(a, "/home/owner/.claude"), "--bind-try");
  assert.equal(lastBindFor(a, "/home/owner/.codex"), "--bind-try");
  assert.equal(lastBindFor(a, "/home/owner"), undefined, "home itself stays read-only");
  const plain = bwrapArgs({ ...base, needsModel: false, offline: false, extraWritable: [] });
  assert.equal(lastBindFor(plain, "/home/owner/.claude"), undefined);
});

test("territory a deployment grants is writable, and only that", () => {
  const a = bwrapArgs({ ...base, needsModel: false, offline: false, extraWritable: ["/srv/client-files"] });
  assert.equal(lastBindFor(a, "/srv/client-files"), "--bind");
});

test("the policy is the deployment's word: off by default, bwrap when said, per-cell lists read from the organism layers only", () => {
  const org = mkdtempSync(join(tmpdir(), "sc-sbx-org-"));
  const inst = mkdtempSync(join(tmpdir(), "sc-sbx-inst-"));
  assert.deepEqual(loadSandboxPolicy(org, inst), { mode: "off", offline: [], writable: {} });
  mkdirSync(join(org, "config"), { recursive: true });
  writeFileSync(join(org, "config", "organism.json"), JSON.stringify({ sandbox: { mode: "bwrap", offline: ["dashboard"] } }));
  mkdirSync(join(inst, "out", "config"), { recursive: true });
  writeFileSync(join(inst, "out", "config", "organism.json"), JSON.stringify({ sandbox: { offline: ["crm-view"], writable: { "contacts-import": ["/srv/cards"] } } }));
  assert.deepEqual(loadSandboxPolicy(org, inst), { mode: "bwrap", offline: ["dashboard", "crm-view"], writable: { "contacts-import": ["/srv/cards"] } });
  rmSync(org, { recursive: true, force: true });
  rmSync(inst, { recursive: true, force: true });
});

const haveBwrap = spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;

test("for real, where bubblewrap runs: own folder writable, a neighbour's not, and offline has no network", { skip: !haveBwrap && "bubblewrap is not usable here" }, () => {
  const inst = mkdtempSync(join(tmpdir(), "sc-sbx-real-"));
  for (const d of ["out/cells/me", "out/cells/neighbour", "out/config", "runs/me"]) mkdirSync(join(inst, d), { recursive: true });
  const args = bwrapArgs({ cell: "me", root: "/nonexistent-release", instance: inst, home: process.env.HOME ?? "/root", nodeDir: dirname(dirname(process.execPath)), needsModel: false, offline: true, extraWritable: [], exists: () => true });
  const script = `
    const fs = require("node:fs");
    const tryWrite = (p) => { try { fs.writeFileSync(p, "x"); return "ok"; } catch (e) { return e.code; } };
    const net = require("node:net").connect({ host: "1.1.1.1", port: 53 });
    net.on("connect", () => { console.log(JSON.stringify(r("connected"))); process.exit(0); });
    net.on("error", (e) => { console.log(JSON.stringify(r(e.code))); process.exit(0); });
    const home = (() => { try { return fs.readdirSync(process.env.HOME); } catch (e) { return e.code; } })();
    const r = (n) => ({ home, own: tryWrite("${inst}/out/cells/me/f"), neighbour: tryWrite("${inst}/out/cells/neighbour/f"), config: tryWrite("${inst}/out/config/f"), store: tryWrite("${inst}/out/bus.sqlite-test"), net: n });
  `;
  const res = spawnSync("bwrap", [...args, "--", process.execPath, "-e", script], { encoding: "utf8", timeout: 20_000 });
  const got = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "{}");
  assert.equal(got.own, "ok");
  assert.equal(got.store, "ok");
  assert.equal(got.neighbour, "EROFS");
  assert.equal(got.config, "EROFS");
  assert.notEqual(got.net, "connected");
  // home holds nothing but the way to the running node (when node lives under home at all)
  const home = process.env.HOME ?? "/root";
  const nodeTop = process.execPath.startsWith(`${home}/`) ? [process.execPath.slice(home.length + 1).split("/")[0]] : [];
  assert.deepEqual(got.home, nodeTop, "the owner's home folder is empty inside the jail");
  rmSync(inst, { recursive: true, force: true });
});

test("home is empty: only the release, the running node and the instance are put back, read-only", () => {
  const a = bwrapArgs({ cell: "c", root: "/home/owner/stemcell", instance: "/home/owner/state", home: "/home/owner", nodeDir: "/home/owner/.nvm/versions/node/v26", needsModel: false, offline: false, extraWritable: [] });
  const i = a.indexOf("--tmpfs", a.indexOf("/tmp") + 1);
  assert.equal(a[i + 1], "/home/owner", "home is replaced by an empty folder");
  for (const p of ["/home/owner/stemcell", "/home/owner/.nvm/versions/node/v26", "/home/owner/state"]) {
    const at = a.indexOf(p, i);
    assert.equal(a[at - 1], "--ro-bind", p);
  }
  assert.ok(!a.includes("/home/owner/.ssh"));
  assert.ok(a.indexOf("/home/owner/state/out") > a.indexOf("/home/owner/state"), "the writable stores come after, over the read-only instance");
  // a release that IS the home folder cannot have home emptied under it
  const same = bwrapArgs({ cell: "c", root: "/home/owner", instance: "/home/owner", home: "/home/owner", needsModel: false, offline: false, extraWritable: [] });
  assert.ok(!same.some((x, k) => x === "--tmpfs" && same[k + 1] === "/home/owner"));
});

test("a cell's process keeps the secrets it declared and loses the ones only other cells declared", () => {
  const env: Record<string, string | undefined> = { PATH: "/usr/bin", MAIL_PASSWORD: "m", TELEGRAM_BOT_TOKEN: "t", GETAPRO_COOKIE: "c", STEM_CELL_SIGNING_KEY: "k", ANTHROPIC_API_KEY: "a" };
  const dropped = dropForeignSecrets(env, ["MAIL_PASSWORD"], [["MAIL_PASSWORD"], ["TELEGRAM_BOT_TOKEN"], ["GETAPRO_COOKIE", "MAIL_PASSWORD"], []]);
  assert.deepEqual(dropped.sort(), ["GETAPRO_COOKIE", "STEM_CELL_SIGNING_KEY", "TELEGRAM_BOT_TOKEN"]);
  assert.equal(env.MAIL_PASSWORD, "m", "its own secret stays");
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(env.STEM_CELL_SIGNING_KEY, undefined, "no cell signs packages");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.ANTHROPIC_API_KEY, "a", "a name no manifest declares is not ours to judge: the model tool may need it");
});
