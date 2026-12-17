#!/usr/bin/env tsx
// Land a package on this machine.
//
//   npx tsx scripts/land.ts --package dist/stem-cell-3.0.0.tar.gz --manifest dist/landing-3.0.0.json \
//                           --target ~/stem-cell [--key ~/.stem-cell/release.pub]
//
// The order is the whole design, and every step exists because the previous one can lie:
//
//   verify   contract, signature, then every file's hash. An unlisted file fails too.
//   install  unpack into releases/<version>/ — never over the live one
//   state    link the instance's state INTO the release, because state must outlive a release
//   health   the release answers for itself BEFORE anything is switched
//   switch   move the `current` symlink atomically
//   health   ask again, because switching is itself a change
//   rollback if the second answer is red, put the previous release back within seconds
//   pin      record the hashes in the instance, so a later edit over ssh is visible
//
// A bad release cannot become the live one. If it somehow does, it stops being live in seconds.
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, relative, resolve } from "node:path";
import { verifyPackage, walkRelease, writePin, type LandingManifest } from "../cell/src/landing.js";
import { LandingLog, humanMs } from "../cell/src/landlog.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const need = (name: string): string => {
  const v = arg(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
};

const pkg = resolve(need("package"));
const manifestPath = resolve(need("manifest"));
const target = resolve(need("target"));
const keyPath = arg("key") ?? process.env.STEM_CELL_PUBLIC_KEY;
const allowUnsigned = process.argv.includes("--allow-unsigned");

const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as LandingManifest;
const releases = join(target, "releases");
// A RELEASE IS ITS CONTENT (4.0.0). The directory is `<version>+<first 12 of the signature>`, so landing
// the same version twice with different content produces two directories instead of one overwritten one.
// Three mechanisms went away with that: staging beside the live release, the "same version, different
// content" refusal, and the version comparison inside the pin. None of them were wrong; all of them were
// working around a directory name that could mean two things.
const sigShort = String(manifest.signature ?? "nosig").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
const release = join(releases, `${manifest.version}+${sigShort}`);
const current = join(target, "current");
const state = join(target, "state");

const sh = (cmd: string, cwd: string): { ok: boolean; out: string } => {
  // NODE_TEST_CONTEXT scrubbed: a nested runner reports to its parent instead of exiting non-zero,
  // and a red health check would read as green. Cost half a day to find in v2.
  const { NODE_TEST_CONTEXT: _c, NODE_OPTIONS: _o, ...env } = process.env;
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8", timeout: 10 * 60_000, env: { ...env, STEM_CELL_INSTANCE: state } });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

const t0 = Date.now();
const step = (label: string) => console.log(`· ${label}`);

// The stopwatch. It lives with the target's STATE, so it survives releases exactly as the spool does —
// a landing log that a successful upgrade deletes would only ever show one landing.
//
// Only machine stages are stamped here, and that is the point: thinking, planning, agreeing and waiting
// are the stages that dominate a first landing, no script can see them, and a report that counted the
// machine's half alone would announce "we land in three seconds" while the calendar says an afternoon.
// `scripts/landlog.ts --note thinking=2h` is where the other half goes.
const landingId = `${manifest.version}:${t0}`;
const landlog = new LandingLog(join(state, "landings.jsonl"));
let lastMark = t0;
const mark = (stage: string, ok: boolean, note?: string): void => {
  const now = Date.now();
  landlog.append({ landing: landingId, id: manifest.id, version: manifest.version, stage, kind: "machine", ms: now - lastMark, ok, ...(note ? { note } : {}) });
  lastMark = now;
};

function filesUnder(root: string, dir = root, acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    // the state symlink is the instance's, not the package's — it is not part of what was signed
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) filesUnder(root, full, acc);
    else acc.push(relative(root, full));
  }
  return acc;
}

/**
 * Put the schema back where the older release can read it — BEFORE the symlink moves.
 *
 * `out/` is linked into every release, so a rollback is old code meeting whatever schema the new
 * release left behind. Old code refuses to open a store newer than its ladder (medium/src/migrate.ts),
 * which is the right refusal and also a rollback that does not roll back. So: ask the release we are
 * going BACK TO what it can read, and have the release we are coming FROM — the only one that knows
 * what its own migration did, and still on disk right now — step down to exactly that.
 *
 * Best-effort by design. A schema that cannot step down must not stop a bad release from being
 * unswitched; it must be SAID, loudly, so the human knows the state file is the thing to look at.
 */
function stepSchemaDownFor(previous: string, from: string): void {
  const wanted = sh("npx tsx scripts/schema.ts --wanted", previous);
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
  const down = sh(`npx tsx scripts/schema.ts --instance ${JSON.stringify(state)} --down-to ${spec}`, from);
  if (down.ok) console.log(`  ✓ schema stepped down to what ${basename(previous)} reads (${spec})`);
  else console.error(`  ✗ SCHEMA DID NOT STEP DOWN (${spec}) — ${basename(previous)} may refuse to open its stores:\n${down.out.slice(-1000)}`);
}

function rollback(previous: string | undefined): never {
  if (!previous) {
    console.error("✗ health is red and there is no previous release to fall back to — nothing is live");
    process.exit(1);
  }
  stepSchemaDownFor(previous, release);
  if (existsSync(current)) unlinkSync(current);
  symlinkSync(previous, current, "dir");
  console.error(`✗ health red after the switch — rolled back to ${basename(previous)} in ${Date.now() - t0}ms`);
  process.exit(1);
}

// ── install ───────────────────────────────────────────────────────────────────
mkdirSync(releases, { recursive: true });
mkdirSync(join(state, "out"), { recursive: true });
// where `current` pointed before we touch anything — the rollback target, read from the link itself
// rather than guessed from the directory listing (the newest release is not necessarily the live one)
const previous = ((): string | undefined => {
  try {
    return resolve(target, readlinkSync(current));
  } catch {
    return undefined;
  }
})();

// NEVER unpack over a release that is LIVE. Found by doing, 2026-08-18: re-landing the same version with
// changed content overwrote the running release in place, health then refused the change — and the live
// release was left dirty against its own pin, so every LATER landing was blocked too. A refused landing
// must cost nothing, so a same-version landing is staged beside the live one and only takes its place
// after health has passed.
// Nothing to stage and nothing to guard: this directory is either new, or it is byte-identical content
// that has landed here before. A refused landing therefore costs a directory nobody was using.
if (existsSync(release)) {
  step(`this exact content has landed here before — unpacking it again`);
  rmSync(release, { recursive: true, force: true });
}
const workdir = release;
mkdirSync(workdir, { recursive: true });
step(`unpacking ${basename(pkg)}`);
const untar = spawnSync("tar", ["-xzf", pkg, "-C", workdir], { encoding: "utf8" });
if (untar.status !== 0) {
  console.error(`✗ unpack failed: ${untar.stderr}`);
  rmSync(workdir, { recursive: true, force: true });
  process.exit(1);
}

mark("unpack", true);

// ── verify ────────────────────────────────────────────────────────────────────
step("verifying contract, signature and every file");
const verdict = verifyPackage(workdir, manifest, filesUnder(workdir), {
  ...(keyPath && existsSync(keyPath) ? { publicKeyPem: readFileSync(keyPath, "utf8") } : {}),
  requireSignature: !allowUnsigned,
});
if (!verdict.ok) {
  for (const r of verdict.reasons) console.error(`  ✗ ${r}`);
  mark("verify", false, verdict.reasons[0]);
  rmSync(workdir, { recursive: true, force: true });
  console.error(`✗ refused — nothing was installed (${Date.now() - t0}ms)`);
  process.exit(1);
}
console.log(`  ✓ ${manifest.contents.length} files${verdict.signatureChecked ? ", signature matches" : ", signature NOT checked"}`);
mark("verify", true);

// ── state outlives the release ────────────────────────────────────────────────
// Found the hard way in a clean room: state inside a release means an upgrade silently starts a new
// life — empty spool, empty journal, no memory of anything.
const link = join(workdir, "out");
if (existsSync(link)) rmSync(link, { recursive: true, force: true });
symlinkSync(join(state, "out"), link, "dir");
step("state linked in — an upgrade must not start a new life");

// ── health before the switch ──────────────────────────────────────────────────
if (manifest.commands.install) {
  step(`install: ${manifest.commands.install}`);
  const res = sh(manifest.commands.install, workdir);
  if (!res.ok) {
    console.error(`✗ install failed:\n${res.out.slice(-2000)}`);
    mark("install", false);
    rmSync(workdir, { recursive: true, force: true });
    process.exit(1);
  }
  mark("install", true);
}
step(`health (before the switch): ${manifest.commands.health}`);
const first = sh(manifest.commands.health, workdir);
if (!first.ok) {
  console.error(`✗ health red — nothing was switched:\n${first.out.slice(-2000)}`);
  mark("health-before", false);
  // a refused landing costs nothing and LEAVES nothing: the staged copy goes, the live one was never touched
  rmSync(workdir, { recursive: true, force: true });
  process.exit(1);
}
mark("health-before", true);

// ── switch, then ask again ────────────────────────────────────────────────────
const tmpLink = `${current}.new`;
if (existsSync(tmpLink)) unlinkSync(tmpLink);
symlinkSync(release, tmpLink, "dir");
renameSync(tmpLink, current); // atomic: nobody ever sees a half-switched organism
step(`switched → ${manifest.version}`);
mark("switch", true, `sig:${String(manifest.signature ?? "")}`);

const second = sh(manifest.commands.health, current);
if (!second.ok) {
  console.error(second.out.slice(-2000));
  mark("health-after", false);
  rollback(previous);
}
mark("health-after", true);

// ── pin ───────────────────────────────────────────────────────────────────────
// The hashes were checked once, just now. From here the release lives on a machine people have a
// shell on, and what actually happens is a well-meant edit nobody records. So the hashes go into the
// instance and get rechecked at boot. Accidents, not adversaries — the owner can switch this off.
// The pin describes WHAT IS HERE NOW, not what the manifest listed. Those differ by exactly the files the
// install step legitimately produces — `npm install` writes a package-lock.json into the release — and
// pinning the manifest's list instead reported that lock file as "appeared after the landing and nothing
// vouches for it" the moment the pin learned to see new files. Verification is the manifest's job and it
// already happened, above, before anything was installed; the pin's job is later edits.
const pinned = writePin(state, release, manifest.version, walkRelease(release));
step(`pinned ${Object.keys(pinned.files).length} files against a later edit`);

mark("pin", true);

// ── the processes that were already running ───────────────────────────────────
//
// Found by looking, 2026-08-19: `current` pointed at the new release for three days while the console
// people were actually using still ran the old one. The switch is atomic for anything STARTED after it
// and invisible to everything already running — so "switched" was true about a symlink and false about
// the organism a person could see.
//
// Supervision stays the deployment's (LAYERS: a cartridge must not own it), so this runs the machine's
// OWN hook and nothing else: `<target>/state/reload` if it exists, or $STEM_CELL_RELOAD_CMD. With
// neither, the gap is PRINTED rather than passed over in silence, because a landing that quietly leaves
// the old code serving is the failure this whole section exists to stop.
const reloadHook = join(state, "reload");
const reloadCmd = process.env.STEM_CELL_RELOAD_CMD ?? (existsSync(reloadHook) ? reloadHook : "");
if (reloadCmd) {
  step(`reload: ${basename(reloadCmd)}`);
  const res = sh(reloadCmd, current);
  mark("reload", res.ok);
  if (!res.ok) {
    // Not a rollback: the release is healthy, the machine's own restart script is not. Say which.
    console.error(`⚠️  the release is live and healthy, but the machine's reload hook failed:\n${res.out.slice(-800)}`);
    console.error(`   whatever was running is still running the OLD code — restart it by hand.`);
  }
} else {
  console.log(`\n·  no reload hook: anything already running still serves the PREVIOUS release.`);
  console.log(`   put a script at ${reloadHook} (or set STEM_CELL_RELOAD_CMD) and the next landing restarts it.`);
}

// ── old releases ──────────────────────────────────────────────────────────────
//
// Keep the live one and the one behind it — the rollback target — and no more. Six releases at 43 MB
// each is how a small instance grows a quarter of a gigabyte of code nobody can run. Staged and retired
// leftovers go too: they are ours, they are named, and nothing points at them.
// Keep the live one and ONE other — the rollback target. `previous` is not enough on its own: an
// interrupted landing can leave `current` already pointing at this very version, and then "previous"
// is the live release, the keep set has one name in it, and the cleanup deletes the only thing left to
// fall back to. Measured on the first run of this code (2026-08-19), which is exactly why it is a rule
// about COUNT rather than about a variable.
const others = readdirSync(releases)
  .filter((n) => n !== basename(release))
  .map((n) => ({ n, at: statSync(join(releases, n)).mtimeMs }))
  .sort((a, b) => b.at - a.at);
const rollbackTarget = previous && basename(previous) !== basename(release) ? basename(previous) : others[0]?.n;
const keep = new Set([basename(release), ...(rollbackTarget ? [rollbackTarget] : [])]);
const removed: string[] = [];
for (const name of readdirSync(releases)) {
  if (keep.has(name)) continue;
  rmSync(join(releases, name), { recursive: true, force: true });
  removed.push(name);
}
if (removed.length) step(`cleaned ${removed.length} old release(s): ${removed.join(", ")}`);

const machineMs = Date.now() - t0;
console.log(`\n✅ landed ${manifest.id} ${manifest.version} in ${humanMs(machineMs)} of MACHINE time`);
console.log(`   the other half: npx tsx scripts/landlog.ts --target ${target} --for ${landingId} --note thinking=2h`);
console.log(`   live:  ${current} → ${relative(target, release)}`);
console.log(`   state: ${state}`);
if (previous) console.log(`   back:  ${basename(previous)} (kept, one command away)`);
