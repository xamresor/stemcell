#!/usr/bin/env tsx
// Land a package on this machine.
//
//   npx tsx scripts/land.ts --package dist/stem-cell-3.0.0.tar.gz --manifest dist/landing-3.0.0.json \
//                           --target ~/stem-cell [--key ~/.stem-cell/release.pub]
//
// The order is the whole design, and every step exists because the previous one can lie:
//
//   verify   contract, signature, then every file's hash. An unlisted file fails too.
//   install  unpack into a releases/ folder nobody has used — never over the live one
//   state    link the instance's state INTO the release, because state must outlive a release
//   health   the release answers for itself BEFORE anything is switched
//   switch   move the `current` symlink atomically
//   health   ask again, because switching is itself a change
//   rollback if the second answer is red, put the previous release back within seconds
//            (red at either point also steps the stores' schema back to what the previous release reads)
//   pin      record the hashes in the instance, so a later edit over ssh is visible
//
// A bad release cannot become the live one. If it somehow does, it stops being live in seconds.
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPackage, walkRelease, writePin, type LandingManifest } from "../cell/src/landing.js";
import { linkEngine } from "../cell/src/genomes.js";
import { LandingLog, humanMs } from "../cell/src/landlog.js";

export interface LandOptions {
  /** the tarball */
  pkg: string;
  /** the landing manifest that travels beside it */
  manifestPath: string;
  target: string;
  /** PEM of the public key this target trusts */
  keyPath?: string;
  allowUnsigned?: boolean;
  /** this machine's own restart command; default is <target>/state/reload when it exists */
  reloadCmd?: string;
}

/** A landing that stopped. The message is for the person. */
export class LandingStopped extends Error {}

/** Everything one landing knows about itself, so the stages below stay small functions. */
interface Landing {
  o: LandOptions;
  manifest: LandingManifest;
  releases: string;
  current: string;
  state: string;
  /** this landing's own folder */
  release: string;
  /** the live release before we touched anything — the rollback target */
  previous: string | undefined;
  id: string;
  t0: number;
  mark: (stage: string, ok: boolean, note?: string) => void;
}

const step = (label: string): void => console.log(`· ${label}`);
const say = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function sh(state: string, cmd: string, cwd: string): { ok: boolean; out: string } {
  // NODE_TEST_CONTEXT scrubbed: a nested runner reports to its parent instead of exiting non-zero,
  // and a red health check would read as green. Cost half a day to find in v2.
  const { NODE_TEST_CONTEXT: _c, NODE_OPTIONS: _o, ...env } = process.env;
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8", timeout: 10 * 60_000, env: { ...env, STEM_CELL_INSTANCE: state } });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function readManifest(path: string): LandingManifest {
  const manifest = JSON.parse(readFileSync(path, "utf8")) as LandingManifest;
  // The version names a folder, and it is read before the signature is checked: "../.." must not get that far.
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(String(manifest.version))) throw new LandingStopped(`the manifest's version ${JSON.stringify(manifest.version)} is not a plain name`);
  return manifest;
}

/**
 * One landing at a time. Two at once would move the same `current` link and clean up each other's folder.
 * The lock names a process; a landing that was killed leaves a lock nobody holds, and it is taken over.
 */
function takeLock(target: string): () => void {
  const path = join(target, ".landing.lock");
  const mine = `${path}.${process.pid}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    writeFileSync(mine, String(process.pid));
    try {
      linkSync(mine, path); // appears with its pid already inside, so nobody ever reads a half-made lock
      return () => rmSync(path, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = holderOf(path);
      if (isRunning(pid)) throw new LandingStopped(`another landing is running here (pid ${pid}, ${path})`);
      // Moved aside and read again: between the look and the move another landing may have taken it over.
      const aside = `${mine}.old`;
      renameSync(path, aside);
      const moved = holderOf(aside);
      if (isRunning(moved)) {
        renameSync(aside, path);
        throw new LandingStopped(`another landing is running here (pid ${moved}, ${path})`);
      }
      rmSync(aside, { force: true });
    } finally {
      rmSync(mine, { force: true });
    }
  }
  throw new LandingStopped(`could not take ${path}`);
}

const holderOf = (lock: string): number => Number(readFileSync(lock, "utf8"));

function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A RELEASE IS ITS CONTENT (4.0.0): the folder is `<version>+<first 12 of the signature>`.
 *
 * And it is always a folder that does not exist yet. The same content can land again (to undo a hand edit),
 * and every unsigned build of one version has the same name — so that name may be the LIVE release. Until
 * 2026-12-22 it was deleted first and verified after: a broken second copy left `current` pointing at nothing.
 */
function freshReleaseDir(releases: string, manifest: LandingManifest): string {
  const sig = String(manifest.signature ?? "nosig").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  const name = `${manifest.version}+${sig}`;
  let dir = join(releases, name);
  for (let n = 2; existsSync(dir); n++) dir = join(releases, `${name}.${n}`);
  return dir;
}

/** Where `current` points, read from the link itself: the newest release is not necessarily the live one. */
function liveRelease(target: string, current: string): string | undefined {
  try {
    const dir = resolve(target, readlinkSync(current));
    return existsSync(dir) ? dir : undefined; // a link to nothing is not something to fall back to
  } catch {
    return undefined;
  }
}

/** Atomic: nobody ever sees a half-switched organism, on the way in or on the way back. */
function switchTo(current: string, release: string): void {
  const tmp = `${current}.new`;
  rmSync(tmp, { force: true });
  symlinkSync(release, tmp, "dir");
  renameSync(tmp, current);
}

/** Files, and everything that is neither a file nor a folder (links, pipes): a package has no business with those. */
function contentsOf(root: string, dir = root, acc: { files: string[]; odd: string[] } = { files: [], odd: [] }): { files: string[]; odd: string[] } {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) contentsOf(root, full, acc);
    else (e.isFile() ? acc.files : acc.odd).push(relative(root, full));
  }
  return acc;
}

/**
 * Put the schema back where the older release can read it — BEFORE the newer one is gone.
 *
 * `out/` is linked into every release, so going back is old code meeting whatever schema the new
 * release left behind. Old code refuses to open a store newer than its ladder (medium/src/migrate.ts),
 * which is the right refusal and also a rollback that does not roll back. So: ask the release we are
 * going BACK TO what it can read, and have the release we are coming FROM — the only one that knows
 * what its own migration did, and still on disk right now — step down to exactly that.
 *
 * Best-effort by design. A schema that cannot step down must not stop a bad release from being
 * unswitched; it must be SAID, loudly, so the human knows the state file is the thing to look at.
 */
function stepSchemaDownFor(previous: string, from: string, state: string): void {
  // `--no`: a missing loader is an answer here, and never a reason to download one in the middle of a rollback
  const schema = "npx --no -- tsx scripts/schema.ts";
  const wanted = existsSync(join(previous, "scripts", "schema.ts")) ? sh(state, `${schema} --wanted`, previous) : { ok: false, out: "" };
  if (!wanted.ok) {
    console.error(`  ! could not ask ${basename(previous)} what schema it reads — leaving the stores as they are`);
    return;
  }
  // "bus 1\nevents 1\nbudget 1" → "bus=1,events=1,budget=1"
  const spec = wanted.out
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 2)
    .map(([label, top]) => `${label}=${top}`)
    .join(",");
  if (!spec) {
    console.error(`  ! ${basename(previous)} named no stores — leaving the schema alone`);
    return;
  }
  const down = sh(state, `${schema} --instance ${JSON.stringify(state)} --down-to ${spec}`, from);
  if (down.ok) console.log(`  ✓ schema stepped down to what ${basename(previous)} reads (${spec})`);
  else console.error(`  ✗ SCHEMA DID NOT STEP DOWN (${spec}) — ${basename(previous)} may refuse to open its stores:\n${down.out.slice(-1000)}`);
}

/** The new release ran a command here, so it may have moved shared things. Hand them back to the previous one. */
function giveBack(l: Landing): void {
  if (!l.previous) return;
  stepSchemaDownFor(l.previous, l.release, l.state);
  linkEngine(l.previous, l.state); // this machine's own workers import the engine through a link
}

/** Refused before the switch: it costs nothing and LEAVES nothing. The live release was never touched. */
function refuse(l: Landing, stage: string, message: string, note?: string): never {
  l.mark(stage, false, note);
  rmSync(l.release, { recursive: true, force: true });
  throw new LandingStopped(message);
}

function unpack(l: Landing): void {
  mkdirSync(l.release);
  step(`unpacking ${basename(l.o.pkg)}`);
  const untar = spawnSync("tar", ["-xzf", l.o.pkg, "-C", l.release], { encoding: "utf8" });
  if (untar.status !== 0) refuse(l, "unpack", `unpack failed: ${untar.stderr || say(untar.error)}`);
  l.mark("unpack", true);
}

function verify(l: Landing): void {
  step("verifying contract, signature and every file");
  const { keyPath } = l.o;
  const { files, odd } = contentsOf(l.release);
  const verdict = verifyPackage(l.release, l.manifest, files, {
    ...(keyPath ? { publicKeyPem: readFileSync(keyPath, "utf8") } : {}),
    requireSignature: !l.o.allowUnsigned,
  });
  // A hash says what a link pointed at a moment ago, not what it will point at. So a link is refused, listed or not.
  const reasons = [...verdict.reasons, ...(odd.length ? [`${odd.length} link(s) or special file(s) in the package: ${odd.slice(0, 3).join(", ")}`] : [])];
  if (reasons.length) {
    for (const r of reasons) console.error(`  ✗ ${r}`);
    refuse(l, "verify", `refused — nothing was installed (${Date.now() - l.t0}ms)`, reasons[0]);
  }
  console.log(`  ✓ ${l.manifest.contents.length} files${verdict.signatureChecked ? ", signature matches" : ", signature NOT checked"}`);
  l.mark("verify", true);
}

function prepare(l: Landing): void {
  // Found the hard way in a clean room: state inside a release means an upgrade silently starts a new
  // life — empty spool, empty journal, no memory of anything.
  const link = join(l.release, "out");
  rmSync(link, { recursive: true, force: true });
  symlinkSync(join(l.state, "out"), link, "dir");
  step("state linked in — an upgrade must not start a new life");

  const { install } = l.manifest.commands;
  if (!install) return;
  step(`install: ${install}`);
  const res = sh(l.state, install, l.release);
  if (!res.ok) refuse(l, "install", `install failed:\n${res.out.slice(-2000)}`);
  l.mark("install", true);
}

/** What a red check said: its red lines first. The answer names every worker, and the last 2000 characters may all be green. */
function whyRed(out: string): string {
  const red = out.split("\n").filter((line) => /^\s*[❌✗]/u.test(line)).slice(0, 40);
  return red.length ? red.join("\n") : out.slice(-2000);
}

function healthBefore(l: Landing): void {
  step(`health (before the switch): ${l.manifest.commands.health}`);
  const res = sh(l.state, l.manifest.commands.health, l.release);
  if (!res.ok) {
    // Asking opened the live stores, and opening them migrates them. The answer is no, so undo that while
    // the only code that can is still on disk.
    giveBack(l);
    refuse(l, "health-before", `health red — nothing was switched:\n${whyRed(res.out)}`);
  }
  l.mark("health-before", true);
}

function switchAndAskAgain(l: Landing): void {
  switchTo(l.current, l.release);
  step(`switched → ${l.manifest.version}`);
  l.mark("switch", true, `sig:${String(l.manifest.signature ?? "")}`);
  const res = sh(l.state, l.manifest.commands.health, l.current);
  l.mark("health-after", res.ok);
  if (res.ok) return;
  console.error(whyRed(res.out));
  rollback(l);
}

function rollback(l: Landing): never {
  if (!l.previous) {
    // Nothing to go back to, and a red release must not stay live: the next landing would take it for the
    // one to fall back to. The folder stays, so somebody can look at it.
    rmSync(l.current, { force: true });
    throw new LandingStopped(`health is red and there is no previous release to fall back to — nothing is live (the red one is in ${l.release})`);
  }
  giveBack(l);
  switchTo(l.current, l.previous);
  throw new LandingStopped(`health red after the switch — rolled back to ${basename(l.previous)} in ${Date.now() - l.t0}ms`);
}

/**
 * The hashes were checked once, just now. From here the release lives on a machine people have a
 * shell on, and what actually happens is a well-meant edit nobody records. So the hashes go into the
 * instance and get rechecked at boot. Accidents, not adversaries — the owner can switch this off.
 *
 * The pin describes WHAT IS HERE NOW, not what the manifest listed: an install step may legitimately
 * write a file. Verification is the manifest's job and it already happened; the pin's job is later edits.
 */
function pin(l: Landing): void {
  const pinned = writePin(l.state, l.release, l.manifest.version, walkRelease(l.release));
  step(`pinned ${Object.keys(pinned.files).length} files against a later edit`);
  l.mark("pin", true);
}

/**
 * The processes that were already running.
 *
 * Found by looking, 2026-08-19: `current` pointed at the new release for three days while the console
 * people were actually using still ran the old one. The switch is atomic for anything STARTED after it
 * and invisible to everything already running.
 *
 * Supervision stays the deployment's (LAYERS: a cartridge must not own it), so this runs the machine's
 * OWN hook and nothing else: `<target>/state/reload` if it exists, or $STEM_CELL_RELOAD_CMD. With
 * neither, the gap is PRINTED rather than passed over in silence.
 */
function reload(l: Landing): void {
  const hook = join(l.state, "reload");
  const cmd = l.o.reloadCmd ?? (existsSync(hook) ? hook : "");
  if (!cmd) {
    console.log(`\n·  no reload hook: anything already running still serves the PREVIOUS release.`);
    console.log(`   put a script at ${hook} (or set STEM_CELL_RELOAD_CMD) and the next landing restarts it.`);
    return;
  }
  step(`reload: ${basename(cmd)}`);
  const res = sh(l.state, cmd, l.current);
  l.mark("reload", res.ok);
  if (res.ok) return;
  // Not a rollback: the release is healthy, the machine's own restart script is not. Say which.
  console.error(`⚠️  the release is live and healthy, but the machine's reload hook failed:\n${res.out.slice(-800)}`);
  console.error(`   whatever was running is still running the OLD code — restart it by hand.`);
}

/**
 * Keep the live release and ONE other — the rollback target — and no more. Six releases at 43 MB each is
 * how a small instance grows a quarter of a gigabyte of code nobody can run. Leftovers of an interrupted
 * landing go too. When `current` was missing there is no known previous one, and the newest folder is kept:
 * deleting the only thing left to fall back to is worse than keeping one folder too many (2026-08-19).
 */
function cleanUp(l: Landing): void {
  const others = readdirSync(l.releases)
    .filter((n) => n !== basename(l.release))
    .map((n) => ({ n, at: statSync(join(l.releases, n)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .map((x) => x.n);
  const keep = l.previous ? basename(l.previous) : others[0];
  const removed = others.filter((n) => n !== keep);
  for (const n of removed) rmSync(join(l.releases, n), { recursive: true, force: true });
  if (removed.length) step(`cleaned ${removed.length} old release(s): ${removed.join(", ")}`);
}

/**
 * The stopwatch. It lives with the target's STATE, so it survives releases exactly as the spool does.
 *
 * Only machine stages are stamped here, and that is the point: thinking, planning, agreeing and waiting
 * are the stages that dominate a first landing, and no script can see them.
 * `scripts/landlog.ts --note thinking=2h` is where the other half goes.
 */
function stopwatch(state: string, manifest: LandingManifest, landing: string, t0: number): Landing["mark"] {
  const log = new LandingLog(join(state, "landings.jsonl"));
  let last = t0;
  return (stage, ok, note) => {
    const now = Date.now();
    log.append({ landing, id: manifest.id, version: manifest.version, stage, kind: "machine", ms: now - last, ok, ...(note ? { note } : {}) });
    last = now;
  };
}

function report(l: Landing): void {
  console.log(`\n✅ landed ${l.manifest.id} ${l.manifest.version} in ${humanMs(Date.now() - l.t0)} of MACHINE time`);
  console.log(`   the other half: npx tsx scripts/landlog.ts --target ${l.o.target} --for ${l.id} --note thinking=2h`);
  console.log(`   live:  ${l.current} → ${relative(l.o.target, l.release)}`);
  console.log(`   state: ${l.state}`);
  if (l.previous) console.log(`   back:  ${basename(l.previous)} (kept, one command away)`);
}

/** The whole landing. Returns the live release's folder, or throws LandingStopped. */
export function land(o: LandOptions): string {
  if (o.keyPath && !existsSync(o.keyPath)) throw new LandingStopped(`no public key at ${o.keyPath}`);
  const manifest = readManifest(o.manifestPath);
  const releases = join(o.target, "releases");
  const current = join(o.target, "current");
  const state = join(o.target, "state");
  mkdirSync(releases, { recursive: true });
  mkdirSync(join(state, "out"), { recursive: true });
  const unlock = takeLock(o.target);
  try {
    if (existsSync(current) && !lstatSync(current).isSymbolicLink()) throw new LandingStopped(`${current} is not a link — this target was not made by a landing`);
    const t0 = Date.now();
    const id = `${manifest.version}:${t0}`;
    const l: Landing = {
      o, manifest, releases, current, state, id, t0,
      release: freshReleaseDir(releases, manifest),
      previous: liveRelease(o.target, current),
      mark: stopwatch(state, manifest, id, t0),
    };
    unpack(l);
    verify(l);
    prepare(l);
    healthBefore(l);
    switchAndAskAgain(l);
    pin(l);
    reload(l);
    cleanUp(l);
    report(l);
    return l.release;
  } finally {
    unlock();
  }
}

function optionsFrom(argv: string[]): LandOptions {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const need = (name: string): string => {
    const v = arg(name);
    if (!v) throw new LandingStopped(`--${name} is required`);
    return resolve(v);
  };
  const key = arg("key") ?? process.env.STEM_CELL_PUBLIC_KEY;
  const reloadCmd = process.env.STEM_CELL_RELOAD_CMD;
  return {
    pkg: need("package"),
    manifestPath: need("manifest"),
    target: need("target"),
    allowUnsigned: argv.includes("--allow-unsigned"),
    ...(key ? { keyPath: resolve(key) } : {}),
    ...(reloadCmd !== undefined ? { reloadCmd } : {}),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    land(optionsFrom(process.argv.slice(2)));
  } catch (e) {
    console.error(`✗ ${say(e)}`);
    process.exit(1);
  }
}
