#!/usr/bin/env tsx
// Build the package: hash every file, write the landing manifest, sign it if a key is configured.
//
//   npx tsx scripts/pack.ts [--out dist] [--version 3.0.0] [--vendor] [--include-untracked] [--from <address>]
//
// Beside a signed package lies `install.sh`, the one command for a new machine (scripts/install.sh is its template). It
// knows the sums of exactly these two files, so all three are published together.
//
// What does NOT go in is as important as what does. Deployment data — out/, runs/, the spool, the
// journal — is the instance's, never the artifact's: one signed package must fit every machine, and a
// package carrying one client's state cannot land on another's server at all.
//
// Signing needs STEM_CELL_SIGNING_KEY (a path to an ed25519 private key in PEM). Without it the
// package is built unsigned and says so loudly, because a quietly unsigned package is worse than an
// obviously unsigned one.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LANDING_CONTRACT, hashFile, keyFingerprint, signManifest, type LandingManifest } from "../cell/src/landing.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Deployment data and build output. Everything here belongs to a machine, not to the artifact. */
const EXCLUDED = new Set(["node_modules", ".git", "out", "runs", "dist", ".claude", "vendor"]);
const EXCLUDED_FILE = /(\.env.*|.*\.sqlite(-wal|-shm)?|events\.jsonl)$/;

/**
 * The harness keeps RECORDS, and a record of a landing on this machine is not part of the next one.
 *
 * Found by the clean room on 2026-08-03, and it caught itself. `cleanroom.sh run` creates
 * `attempts/NNN/run.log`, tees the whole run into it, and then packs the tree — so the artifact carried
 * a hash of a file the very same run was still writing, and verification refused the package as
 * "modified". It was not modified in transit; it was modified by us, a moment after we hashed it.
 * Twenty files shipped this way, each one either a log of a previous landing or a playground instance's
 * own state.
 *
 * Matched by PATH, not by name, so nothing else that happens to be called `instances` or `attempts`
 * vanishes from an artifact by accident.
 */
const EXCLUDED_PATH = [
  join("harness", "cleanroom", "attempts"),
  join("harness", "playgrounds", "instances"),
  join("harness", "seed", "runs"),
];

const belongsInAPackage = (path: string): boolean =>
  !path.split("/").some((part) => EXCLUDED.has(part)) &&
  !EXCLUDED_FILE.test(basename(path)) &&
  !EXCLUDED_PATH.some((p) => path.startsWith(p + sep));

function git(root: string, ...args: string[]): string[] {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`a package is built from a git checkout, and git said: ${(r.stderr || String(r.error)).trim()}`);
  return r.stdout.split("\0").filter(Boolean);
}

export interface PackOptions {
  /** carry the npm cache from scripts/vendor.ts, for a target with no internet */
  vendored?: boolean;
  /** take files git does not know yet; for trying things out, never for a release */
  includeUntracked?: boolean;
}

/**
 * What goes in: the files git tracks, as they are on disk now.
 *
 * It used to be everything in the folder, and then a `credentials.json` somebody left beside a worker was
 * signed and shipped (2026-12-22). A file git does not know stops the build instead of being dropped, because
 * the other reason for one is new code nobody has added yet, and a package without it is broken.
 */
export function filesToPack(root: string, o: PackOptions = {}): string[] {
  const tracked = git(root, "ls-files", "-z").filter(belongsInAPackage).filter((f) => existsSync(join(root, f)));
  const untracked = git(root, "ls-files", "-z", "--others", "--exclude-standard").filter(belongsInAPackage);
  if (untracked.length && !o.includeUntracked) {
    throw new Error(`${untracked.length} file(s) here are not in git: ${untracked.slice(0, 5).join(", ")}${untracked.length > 5 ? " …" : ""}\n  add them, remove them, or say --include-untracked`);
  }
  const files = [...tracked, ...(o.includeUntracked ? untracked : []), ...(o.vendored ? vendorFiles(root) : [])].sort();
  if (!files.length) throw new Error(`git tracks nothing in ${root} — nothing to pack`);
  // the landing refuses links (scripts/land.ts), so say it here, where it can still be fixed
  const links = files.filter((f) => lstatSync(join(root, f)).isSymbolicLink());
  if (links.length) throw new Error(`a package holds plain files only, and these are links: ${links.join(", ")}`);
  return files;
}

/** The npm cache is ignored by git on purpose, so it is read from disk. npm's own logs stay behind. */
function vendorFiles(root: string): string[] {
  const cache = join(root, "vendor", "npm-cache", "_cacache");
  if (!existsSync(cache)) throw new Error("--vendor needs the cache first: npx tsx scripts/vendor.ts");
  return readdirSync(cache, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(root, join(e.parentPath, e.name)));
}

/**
 * Dev dependencies are installed deliberately. A release is asked two questions on the target — "would you
 * work here", and in the clean room "are you still green" — and the things that answer them are dev
 * dependencies: tsx to run the TypeScript sources at all, tsc, the test runner.
 *
 * `npm ci`, not `npm install`: the lockfile is in the package and signed with it, and `ci` installs exactly
 * that or fails. With `install` one signed release was a different set of libraries on every day it landed.
 * `--offline` forbids npm the network, so a closed contour with a package missing fails here, not half way in.
 */
export const installCommand = (vendored: boolean): string =>
  `npm ci ${vendored ? "--offline --cache vendor/npm-cache " : ""}--no-audit --no-fund`;

// A deliberately dumb read of the manifests: pack must not import the manifest parser, or one cell
// that fails to parse would take the whole build down instead of being reported by the gate that
// exists for exactly that.
function readList(key: string, path: string): string[] {
  const m = new RegExp(`^${key}\\s*=\\s*\\[([^\\]]*)\\]`, "m").exec(readFileSync(path, "utf8"));
  return m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!) : [];
}

function describe(root: string, version: string, files: string[], vendored: boolean): LandingManifest {
  // Only the shipped workers: an example's manifest must not add its effects to the release.
  const cells = files.filter((f) => f.startsWith("genome/") && f.endsWith("cell.toml")).map((f) => join(root, f));
  return {
    landing_contract: LANDING_CONTRACT,
    id: "stem-cell-organism",
    version,
    built_at: new Date().toISOString(),
    builder: process.env.USER ?? "unknown",
    commands: {
      install: installCommand(vendored),
      health: "npx tsx scripts/stem-cell.ts health",
      // What a bare start does. Process supervision belongs to the DEPLOYMENT, not to a cartridge and not
      // to this manifest: scripts/systemd/ has user units for the console, the pump and the schedule, and
      // until they are installed a cleanly landed release works its queue and serves no pages.
      start: "npx tsx scripts/stem-cell.ts pump --max 50",
      stop: "true",
    },
    requires: {
      // Node plus whatever the cells' workers need. It is advisory — health is the enforcement — but it
      // belongs in the artifact: "this release wants python3" is something a target should be able to
      // read before it lands anything, not discover from a cartridge that refuses to switch on.
      runtime: { node: ">=22", ...Object.fromEntries(cells.flatMap((p) => readList("commands", p)).map((c) => [c, "on PATH"])) },
      // NAMES only. A value here would be a secret riding inside a public artefact.
      env: ["STEM_CELL_INSTANCE"],
      effects: [...new Set(cells.flatMap((p) => readList("effects", p)))],
    },
    contents: files.map((path) => ({ path, ...hashFile(join(root, path)) })),
  };
}

function sign(manifest: LandingManifest, keyPath: string | undefined): LandingManifest {
  if (!keyPath || !existsSync(keyPath)) {
    console.warn("⚠️  built UNSIGNED — set STEM_CELL_SIGNING_KEY to a PEM ed25519 key to sign");
    return manifest;
  }
  const pub = `${keyPath}.pub`;
  return signManifest(manifest, readFileSync(keyPath, "utf8"), existsSync(pub) ? keyFingerprint(readFileSync(pub, "utf8")) : undefined);
}

const sumOf = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/** The installer of this very package. It fetches from the release with this version's name, never from "latest". */
export function installer(template: string, o: { version: string; tarball: string; manifest: string; publicKey: string; repository: string; from?: string }): string {
  const values: Record<string, string> = {
    VERSION: o.version, PACKAGE_SUM: sumOf(o.tarball), MANIFEST_SUM: sumOf(o.manifest), KEY: o.publicKey.trim(),
    FROM: o.from ?? `${o.repository}/releases/download/v${o.version}`, LATEST: `${o.repository}/releases/latest/download`,
  };
  for (const [name, v] of Object.entries(values)) if (/['\\]/.test(v)) throw new Error(`${name} cannot stand in a shell script: ${v}`);
  return template.replace(/@([A-Z_]+)@/g, (_, name: string) => values[name] ?? "");
}

function writeInstaller(version: string, outDir: string, tarball: string, manifest: string, from: string | undefined): void {
  const pub = `${process.env.STEM_CELL_SIGNING_KEY}.pub`;
  if (!existsSync(pub)) {
    console.log("   no install.sh: it is made for a signed package only, and its public key lies beside the private one as <key>.pub");
    return;
  }
  const { repository } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { repository: { url: string } };
  const path = join(outDir, "install.sh");
  const text = installer(readFileSync(join(ROOT, "scripts", "install.sh"), "utf8"), {
    version, tarball, manifest, publicKey: readFileSync(pub, "utf8"), repository: repository.url.replace(/^git\+|\.git$/g, ""), ...(from ? { from } : {}),
  });
  writeFileSync(path, text, { mode: 0o755 });
  console.log(`   ${path}`);
}

function main(argv: string[]): void {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const vendored = argv.includes("--vendor");
  const version = arg("version") ?? (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  const outDir = resolve(arg("out") ?? join(ROOT, "dist"));
  const files = filesToPack(ROOT, { vendored, includeUntracked: argv.includes("--include-untracked") });
  const manifest = sign(describe(ROOT, version, files, vendored), process.env.STEM_CELL_SIGNING_KEY);

  mkdirSync(outDir, { recursive: true });
  const manifestPath = join(outDir, `landing-${version}.json`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const tarball = join(outDir, `stem-cell-${version}.tar.gz`);
  // the list goes in on stdin: a vendored cache is long enough to overflow a command line
  const tar = spawnSync("tar", ["-czf", tarball, "-C", ROOT, "--null", "-T", "-"], { encoding: "utf8", input: files.join("\0") });
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);

  console.log(
    `📦 ${files.length} files · ${(statSync(tarball).size / 1024).toFixed(0)} KB · ${manifest.signature ? `signed (${manifest.key_id ?? "no key id"})` : "UNSIGNED"}` +
      (vendored ? ` · vendored for ${process.platform}-${process.arch} (installs offline)` : ""),
  );
  console.log(`   ${tarball}`);
  console.log(`   ${manifestPath}`);
  writeInstaller(version, outDir, tarball, manifestPath, arg("from"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
