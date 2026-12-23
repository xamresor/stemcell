// The landing itself, end to end, with packages of one or two files: no npm, no network.
//
// Until 2026-12-22 only the library under it (cell/src/landing.ts) had tests, and a second landing of a live
// release could delete it. Each case here is one way a landing goes wrong, and asks the same question: what is live now?
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isLocked, takeLock } from "@stem-cell/medium";
import { hashFile, signManifest, type LandingManifest } from "../../cell/src/landing.js";
import { land, LandingStopped, type LandOptions } from "../land.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
process.env.npm_config_offline = "true"; // whatever goes wrong below, npx may not fetch anything
const keys = generateKeyPairSync("ed25519");
const PRIVATE = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PUBLIC = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

interface Package {
  version?: string;
  files?: Record<string, string>;
  health?: string;
  install?: string;
  signed?: boolean;
  /** damage done after signing, as in transit */
  damage?: (tree: string) => void;
}

function room(t: { after(fn: () => void): void }) {
  const base = mkdtempSync(join(tmpdir(), "sc-land-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const target = join(base, "target");
  const keyPath = join(base, "release.pub");
  writeFileSync(keyPath, PUBLIC);
  let n = 0;

  function pack(p: Package): LandOptions {
    const dir = join(base, `p${n++}`);
    const tree = join(dir, "tree");
    const files = p.files ?? { "a.txt": "hello" };
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(tree, rel)), { recursive: true });
      writeFileSync(join(tree, rel), body);
    }
    const plain: LandingManifest = {
      landing_contract: 1, id: "tiny", version: p.version ?? "1.0.0", built_at: "2026-12-22T00:00:00.000Z",
      commands: { health: p.health ?? "true", ...(p.install ? { install: p.install } : {}) },
      requires: {},
      contents: Object.keys(files).map((path) => ({ path, ...hashFile(join(tree, path)) })),
    };
    p.damage?.(tree);
    const manifestPath = join(dir, "landing.json");
    writeFileSync(manifestPath, JSON.stringify(p.signed ? signManifest(plain, PRIVATE) : plain));
    const pkg = join(dir, "p.tar.gz");
    assert.equal(spawnSync("tar", ["-czf", pkg, "-C", tree, "."]).status, 0);
    return { pkg, manifestPath, target, ...(p.signed ? { keyPath } : { allowUnsigned: true }) };
  }

  return {
    target,
    pack,
    land: (p: Package) => land(pack(p)),
    refused: (p: Package, why: RegExp) => assert.throws(() => land(pack(p)), (e: unknown) => e instanceof LandingStopped && why.test(e.message)),
    /** what a person would see: the content behind `current`, or undefined when nothing is live */
    live: (file = "a.txt"): string | undefined => (existsSync(join(target, "current", file)) ? readFileSync(join(target, "current", file), "utf8") : undefined),
    releases: () => readdirSync(join(target, "releases")).sort(),
  };
}

test("a refusal names the worker that is red, however many green ones are listed after it", (t) => {
  const health = `echo "❌ mailer"; echo "    ✗ config host"; for i in $(seq 200); do echo "✅ worker-$i is fine and says so"; done; exit 1`;
  room(t).refused({ health }, /❌ mailer\n {4}✗ config host/);
});

test("a healthy package becomes live, keeps its state outside, and is pinned", (t) => {
  const r = room(t);
  const dir = r.land({ signed: true });
  assert.equal(r.live(), "hello");
  assert.equal(readlinkSync(join(dir, "out")), join(r.target, "state", "out"));
  assert.equal((JSON.parse(readFileSync(join(r.target, "state", "out", "pin.json"), "utf8")) as { release: string }).release, basename(dir));
  assert.equal(isLocked(join(r.target, ".landing.lock")), false);
});

test("the live release survives a broken second copy of itself", (t) => {
  const r = room(t);
  r.land({ signed: true });
  r.refused({ signed: true, damage: (tree) => writeFileSync(join(tree, "a.txt"), "corrupted in transit") }, /refused — nothing was installed/);
  assert.equal(r.live(), "hello");
  assert.equal(r.releases().length, 1, "and the refused copy left nothing behind");
});

test("two unsigned builds of one version share a name, and the red one does not take the live one with it", (t) => {
  const r = room(t);
  r.land({ files: { "a.txt": "first" } });
  r.refused({ files: { "a.txt": "second" }, health: "false" }, /health red — nothing was switched/);
  assert.equal(r.live(), "first");
});

test("landing the same content again repairs a hand edit", (t) => {
  const r = room(t);
  r.land({ signed: true });
  writeFileSync(join(r.target, "current", "a.txt"), "quick fix over ssh");
  r.land({ signed: true });
  assert.equal(r.live(), "hello");
});

const RED_AFTER = 'test ! -e "$STEM_CELL_INSTANCE/asked" && touch "$STEM_CELL_INSTANCE/asked"'; // green once, then red

test("a first landing that turns red after the switch leaves nothing live, and is never a rollback target", (t) => {
  const r = room(t);
  r.refused({ health: RED_AFTER }, /nothing is live/);
  assert.equal(r.live(), undefined);
  assert.throws(() => readlinkSync(join(r.target, "current")), "the link itself is gone");
  r.refused({ version: "1.0.1", health: "false" }, /nothing was switched/);
  assert.equal(r.live(), undefined);
});

test("an upgrade that turns red after the switch puts the previous release back", (t) => {
  const r = room(t);
  r.land({ files: { "a.txt": "old" } });
  r.refused({ version: "2.0.0", files: { "a.txt": "new" }, health: RED_AFTER }, /rolled back to 1\.0\.0/);
  assert.equal(r.live(), "old");
});

test("a link in a package is refused, listed or not", (t) => {
  const r = room(t);
  r.refused({ signed: true, damage: (tree) => symlinkSync("/tmp/evil-npmrc", join(tree, ".npmrc")) }, /refused/);
  r.refused({ signed: true, files: { "a.txt": "x", "b.txt": "x" }, damage: (tree) => { rmSync(join(tree, "b.txt")); symlinkSync("a.txt", join(tree, "b.txt")); } }, /refused/);
  assert.equal(r.live(), undefined);
});

test("a version that is a path, a missing key and a running landing all stop before anything is unpacked", (t) => {
  const r = room(t);
  r.refused({ version: "../../elsewhere" }, /not a plain name/);
  const o = r.pack({ signed: true });
  assert.throws(() => land({ ...o, keyPath: "/no/such/key", allowUnsigned: true }), /no public key/);
  mkdirSync(r.target, { recursive: true });
  const letGo = takeLock(join(r.target, ".landing.lock"))!;
  assert.throws(() => land(o), /another landing is running/);
  letGo();
  writeFileSync(join(r.target, ".landing.lock"), String(process.pid)); // what a killed landing of an older release left
  land(o);
  assert.equal(r.live(), "hello");
});

test("only the live release and the one before it are kept", (t) => {
  const r = room(t);
  for (const version of ["1.0.0", "2.0.0", "3.0.0"]) r.land({ version });
  assert.deepEqual(r.releases(), ["2.0.0+nosig", "3.0.0+nosig"]);
});

// A stand-in for scripts/schema.ts over a store that is one number in a file. `npx tsx` finds the loader in the
// linked node_modules, so nothing is fetched.
const schemaScript = (top: number): string => `import { readFileSync, writeFileSync } from "node:fs";
if (process.argv.includes("--wanted")) console.log("bus ${top}");
else {
  const file = process.env.STEM_CELL_INSTANCE + "/out/schema";
  if (Number(readFileSync(file, "utf8")) > ${top}) throw new Error("I do not know this schema");
  writeFileSync(file, /bus=(\\d+)/.exec(process.argv.at(-1)!)![1]!);
}
`;
const withSchema = (version: string, top: number, health: string): Package => ({
  version, health,
  install: `ln -s ${JSON.stringify(join(ROOT, "node_modules"))} node_modules`,
  files: { "a.txt": version, "package.json": '{"type":"module"}', "scripts/schema.ts": schemaScript(top) },
});

for (const [when, health] of [
  ["before the switch", 'echo 2 > "$STEM_CELL_INSTANCE/out/schema"; false'],
  ["after the switch", `echo 2 > "$STEM_CELL_INSTANCE/out/schema"; ${RED_AFTER}`],
] as const) {
  test(`a health check that migrated the stores and turned red ${when} hands them back readable`, (t) => {
    const r = room(t);
    r.land(withSchema("1.0.0", 1, 'echo 1 > "$STEM_CELL_INSTANCE/out/schema"'));
    r.refused(withSchema("2.0.0", 2, health), /health red/);
    assert.equal(r.live(), "1.0.0");
    assert.equal(readFileSync(join(r.target, "state", "out", "schema"), "utf8").trim(), "1", "the old release reads schema 1 and nothing newer");
  });
}

test("the command line: a refusal is exit 1 with its reason, a landing is exit 0", (t) => {
  const r = room(t);
  const o = r.pack({});
  const run = (...args: string[]) => spawnSync(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "scripts", "land.ts"), ...args], { encoding: "utf8" });
  const args = ["--package", o.pkg, "--manifest", o.manifestPath, "--target", o.target];
  const no = run(...args);
  assert.equal(no.status, 1);
  assert.match(no.stderr, /unsigned and this target requires a signature/);
  assert.equal(run(...args, "--allow-unsigned").status, 0);
  assert.match(run("--package", o.pkg).stderr, /--manifest is required/);
});
