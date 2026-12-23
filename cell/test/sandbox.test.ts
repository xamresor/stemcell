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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bwrapArgs, canJail, loadSandboxPolicy, dropForeignSecrets, seenFrom, serverJail, unseenBy } from "../src/sandbox.js";

const base = { cells: ["lead-triage"], root: "/srv/sc/current", instance: "/srv/sc/state", home: "/home/owner", exists: () => true };

/** the path a flag pair binds, in order: ["--bind", "/a", "/a", ...] → [["--bind", "/a"], ...] */
function binds(args: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === "--bind" || args[i] === "--ro-bind" || args[i] === "--bind-try" || args[i] === "--ro-bind-try") out.push([args[i]!, args[i + 1]!]);
  return out;
}
const lastBindFor = (args: string[], path: string) => binds(args).filter(([, p]) => p === path).at(-1)?.[0];

test("the system is read-only, the shared stores writable, other cells read-only, its own folders writable", () => {
  const a = bwrapArgs({ ...base, offline: false, extraWritable: [] });
  assert.equal(lastBindFor(a, "/"), "--ro-bind");
  assert.equal(lastBindFor(a, "/srv/sc/state/out"), "--bind", "queue, journal and ledger live here");
  assert.equal(lastBindFor(a, "/srv/sc/state/out/cells"), "--ro-bind");
  assert.equal(lastBindFor(a, "/srv/sc/state/out/config"), "--ro-bind", "a cell cannot grant itself anything");
  assert.equal(lastBindFor(a, "/srv/sc/state/out/learned"), "--ro-bind", "nor let code of its own answer for somebody's model");
  assert.equal(lastBindFor(bwrapArgs({ ...base, keepsCode: true, offline: false, extraWritable: [] }), "/srv/sc/state/out/learned"), "--bind");
  assert.equal(lastBindFor(a, "/srv/sc/state/out/cells/lead-triage"), "--bind");
  assert.equal(lastBindFor(a, "/srv/sc/state/runs/lead-triage"), "--bind");
  // order matters in bubblewrap: the narrower bind must come after the wider one
  const pos = (p: string) => binds(a).findIndex(([, x]) => x === p);
  assert.ok(pos("/srv/sc/state/out") < pos("/srv/sc/state/out/cells"));
  assert.ok(pos("/srv/sc/state/out/cells") < pos("/srv/sc/state/out/cells/lead-triage"));
});

test("offline means no network namespace at all; otherwise the network is left alone", () => {
  assert.ok(bwrapArgs({ ...base, offline: true, extraWritable: [] }).includes("--unshare-net"));
  assert.ok(!bwrapArgs({ ...base, offline: false, extraWritable: [] }).includes("--unshare-net"));
});

test("the login and the settings of the model's tool are in nobody's jail: a model is asked outside", () => {
  const a = bwrapArgs({ ...base, offline: false, extraWritable: [] });
  assert.ok(!a.some((x) => /\.claude|\.codex/.test(x)));
});

test("a model that is asked outside opens no folder that the worker does not see, and none with a secret of this machine in it", () => {
  const s = { ...base, root: "/home/owner/sc", instance: "/home/owner/state", nodeDir: "/home/owner/.nvm/node", offline: false, extraWritable: ["/home/owner/cards"], extraReadable: ["/home/owner/project"], hidden: ["/srv/door"], unreadable: ["/home/owner/state/.env"] };
  const seen = (p: string): boolean => seenFrom(s, p);
  for (const p of ["/home/owner/sc/docs", "/home/owner/project/src", "/home/owner/cards", "/home/owner/state/genome", "/srv/docs", "/usr/share/doc"]) assert.ok(seen(p), p);
  for (const p of ["/home/owner/.ssh", "/home/owner", "/home", "/", "/home/owner/projects", "/home/owner/state", "/home/owner/state/.env", "/home/owner/state/out", "/home/owner/state/out/connections/mail", "/srv/door", "/srv", "/tmp/x", "/run/user/1000"]) assert.ok(!seen(p), p);
});

test("territory a deployment grants is writable, and only that", () => {
  const a = bwrapArgs({ ...base, offline: false, extraWritable: ["/srv/client-files"] });
  assert.equal(lastBindFor(a, "/srv/client-files"), "--bind");
});

test("the policy is the deployment's word: off by default, bwrap when said, per-cell lists read from the organism layers only", () => {
  const org = mkdtempSync(join(tmpdir(), "sc-sbx-org-"));
  const inst = mkdtempSync(join(tmpdir(), "sc-sbx-inst-"));
  assert.deepEqual(loadSandboxPolicy(org, inst), { mode: "off", offline: [], writable: {}, readable: {} });
  mkdirSync(join(org, "config"), { recursive: true });
  writeFileSync(join(org, "config", "organism.json"), JSON.stringify({ sandbox: { mode: "bwrap", offline: ["dashboard"] } }));
  mkdirSync(join(inst, "out", "config"), { recursive: true });
  writeFileSync(join(inst, "out", "config", "organism.json"), JSON.stringify({ sandbox: { offline: ["crm-view"], writable: { "contacts-import": ["/srv/cards"] }, readable: { "doc-search": ["/home/owner/docs", "docs"] } } }));
  assert.deepEqual(loadSandboxPolicy(org, inst), { mode: "bwrap", offline: ["dashboard", "crm-view"], writable: { "contacts-import": ["/srv/cards"] }, readable: { "doc-search": ["/home/owner/docs"] } });
  rmSync(org, { recursive: true, force: true });
  rmSync(inst, { recursive: true, force: true });
});

test("for real, where bubblewrap runs: own folder writable, a neighbour's not, and offline has no network", { skip: !canJail() && "bubblewrap is not usable here" }, () => {
  const inst = mkdtempSync(join(tmpdir(), "sc-sbx-real-"));
  for (const d of ["out/cells/me", "out/cells/neighbour", "out/config", "out/learned", "runs/me"]) mkdirSync(join(inst, d), { recursive: true });
  const args = bwrapArgs({ cells: ["me"], root: "/nonexistent-release", instance: inst, home: process.env.HOME ?? "/root", nodeDir: dirname(dirname(process.execPath)), offline: true, extraWritable: [], exists: () => true });
  const script = `
    const fs = require("node:fs");
    const tryWrite = (p) => { try { fs.writeFileSync(p, "x"); return "ok"; } catch (e) { return e.code; } };
    const net = require("node:net").connect({ host: "1.1.1.1", port: 53 });
    net.on("connect", () => { console.log(JSON.stringify(r("connected"))); process.exit(0); });
    net.on("error", (e) => { console.log(JSON.stringify(r(e.code))); process.exit(0); });
    const home = (() => { try { return fs.readdirSync(process.env.HOME); } catch (e) { return e.code; } })();
    const r = (n) => ({ home, own: tryWrite("${inst}/out/cells/me/f"), neighbour: tryWrite("${inst}/out/cells/neighbour/f"), config: tryWrite("${inst}/out/config/f"), learned: tryWrite("${inst}/out/learned/f"), store: tryWrite("${inst}/out/bus.sqlite-test"), net: n });
  `;
  const res = spawnSync("bwrap", [...args, "--", process.execPath, "-e", script], { encoding: "utf8", timeout: 20_000 });
  const got = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "{}");
  assert.equal(got.own, "ok");
  assert.equal(got.store, "ok");
  assert.equal(got.neighbour, "EROFS");
  assert.equal(got.config, "EROFS");
  assert.equal(got.learned, "EROFS");
  assert.notEqual(got.net, "connected");
  // home holds nothing but the way to the running node (when node lives under home at all)
  const home = process.env.HOME ?? "/root";
  const nodeTop = process.execPath.startsWith(`${home}/`) ? [process.execPath.slice(home.length + 1).split("/")[0]] : [];
  assert.deepEqual(got.home, nodeTop, "the owner's home folder is empty inside the jail");
  rmSync(inst, { recursive: true, force: true });
});

// Until 2026-12-23 it could: `systemd-run --user` and the socket of Docker answered from inside, and both start a program
// with the whole of the owner's home in front of it. Read-only does not close a socket.
test("for real: nobody outside can be asked to do it instead, and no process outside can be seen or stopped", { skip: !canJail() && "bubblewrap is not usable here" }, () => {
  const inst = mkdtempSync(join(tmpdir(), "sc-sbx-out-"));
  for (const d of ["out/cells/me", "out/config", "out/learned", "runs/me"]) mkdirSync(join(inst, d), { recursive: true });
  const args = bwrapArgs({ cells: ["me"], root: "/nonexistent-release", instance: inst, home: process.env.HOME ?? "/root", nodeDir: dirname(dirname(process.execPath)), offline: false, extraWritable: [] });
  const script = `
    const fs = require("node:fs");
    const seen = (p) => { try { return fs.readdirSync(p); } catch (e) { return e.code; } };
    const signal = (() => { try { process.kill(${process.pid}, 0); return "reached"; } catch (e) { return e.code; } })();
    const names = (() => { try { return fs.readFileSync("/etc/resolv.conf", "utf8").length > 0; } catch (e) { return e.code; } })();
    console.log(JSON.stringify({ run: seen("/run"), mine: seen("/run/user/" + process.getuid()), signal, names, processes: seen("/proc").filter((n) => /^\\d+$/.test(n)).length }));
  `;
  const res = spawnSync("bwrap", [...args, "--", process.execPath, "-e", script], { encoding: "utf8", timeout: 20_000 });
  const got = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "{}");
  // what a machine needs to look up a name in the network, and the empty folder a program may put its own sockets into
  assert.deepEqual((got.run as string[]).filter((n) => !["systemd", "NetworkManager", "resolvconf", "connman", "user"].includes(n)), []);
  assert.deepEqual(got.mine, []);
  assert.equal(got.signal, "ESRCH");
  assert.ok(got.processes <= 3, `it sees itself and what holds the jail, not ${got.processes} processes`);
  assert.equal(got.names, existsSync("/etc/resolv.conf") || "ENOENT");
  rmSync(inst, { recursive: true, force: true });
});

test("home is empty: only the release, the running node and the instance are put back, read-only", () => {
  const a = bwrapArgs({ cells: ["c"], root: "/home/owner/stemcell", instance: "/home/owner/state", home: "/home/owner", nodeDir: "/home/owner/.nvm/versions/node/v26", offline: false, extraWritable: [] });
  const i = a.findIndex((x, k) => x === "--tmpfs" && a[k + 1] === "/home/owner");
  assert.ok(i > 0, "home is replaced by an empty folder");
  for (const p of ["/home/owner/stemcell", "/home/owner/.nvm/versions/node/v26", "/home/owner/state"]) {
    const at = a.indexOf(p, i);
    assert.equal(a[at - 1], "--ro-bind", p);
  }
  assert.ok(!a.includes("/home/owner/.ssh"));
  assert.ok(a.indexOf("/home/owner/state/out") > a.indexOf("/home/owner/state"), "the writable stores come after, over the read-only instance");
  // a release that IS the home folder cannot have home emptied under it
  const same = bwrapArgs({ cells: ["c"], root: "/home/owner", instance: "/home/owner", home: "/home/owner", offline: false, extraWritable: [] });
  assert.ok(!same.some((x, k) => x === "--tmpfs" && same[k + 1] === "/home/owner"));
});

// The program that stands between us and a service holds a key, and is somebody else's code (2026-12-23).
test("for real: the program of an outside service has a home of its own and sees nothing of the owner's, and no worker sees that home", { skip: !canJail() && "bubblewrap is not usable here" }, () => {
  const inst = mkdtempSync(join(tmpdir(), "sc-sbx-srv-"));
  const theirs = mkdtempSync(join(tmpdir(), "sc-sbx-notes-"));
  const own = join(inst, "out", "connections", "post");
  for (const d of [own, join(inst, "out", "cells", "me"), join(inst, "out", "config"), join(inst, "out", "learned"), join(inst, "runs", "me")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(inst, ".env"), "KEY=1");
  writeFileSync(join(own, "login"), "x");
  writeFileSync(join(theirs, "note"), "x");
  const [home, nodeDir] = [process.env.HOME ?? "/root", dirname(dirname(process.execPath))];
  const look = (jail: string[], paths: string[]): Record<string, unknown> => {
    const script = `const fs = require("node:fs"); const seen = (p) => { try { return fs.readdirSync(p); } catch (e) { return e.code; } }; const write = (p) => { try { fs.writeFileSync(p + "/new", "x"); return "ok"; } catch (e) { return e.code; } };
      console.log(JSON.stringify({ home: process.env.HOME, cwd: process.cwd(), sees: ${JSON.stringify(paths)}.map(seen), writes: ${JSON.stringify(paths)}.map(write) }));`;
    const r = spawnSync("bwrap", [...jail, "--", process.execPath, "-e", script], { encoding: "utf8", timeout: 20_000 });
    return JSON.parse(r.stdout.trim() || JSON.stringify({ failed: r.stderr })) as Record<string, unknown>;
  };
  const spec = { own, instance: inst, home, nodeDir };
  const note = join(theirs, "note");
  assert.equal(unseenBy(spec, ["/bin/sh", join(own, "login"), process.execPath, "/tmp/not/there", note]), note, "what stands on the disk and not in the jail");
  assert.equal(unseenBy({ ...spec, reads: [theirs] }, [note]), undefined);
  assert.deepEqual(look(serverJail(spec), [own, inst, theirs]), { home: own, cwd: own, sees: [["login"], ["out"], "ENOENT"], writes: ["ok", "ok", "ENOENT"] });
  assert.ok(!existsSync(join(inst, "new")), "what it writes beside its home goes nowhere");
  assert.deepEqual(look(serverJail({ ...spec, reads: [theirs] }), [theirs]).writes, ["EROFS"]);
  assert.deepEqual(look(serverJail({ ...spec, writes: [theirs] }), [theirs]).writes, ["ok"], "a folder that the owner named for it");
  const worker = bwrapArgs({ cells: ["me"], root: "/nonexistent-release", instance: inst, home, nodeDir, offline: false, extraWritable: [] });
  assert.deepEqual(look(worker, [join(inst, "out", "connections")]).sees, [[]]);
  rmSync(inst, { recursive: true, force: true });
  rmSync(theirs, { recursive: true, force: true });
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
