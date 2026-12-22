#!/usr/bin/env tsx
// Build the package: hash every file, write the landing manifest, sign it if a key is configured.
//
//   npx tsx scripts/pack.ts [--out dist] [--version 3.0.0]
//
// What does NOT go in is as important as what does. Deployment data — out/, runs/, the spool, the
// journal — is the instance's, never the artifact's: one signed package must fit every machine, and a
// package carrying one client's state cannot land on another's server at all.
//
// Signing needs STEM_CELL_SIGNING_KEY (a path to an ed25519 private key in PEM). Without it the
// package is built unsigned and says so loudly, because a quietly unsigned package is worse than an
// obviously unsigned one.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LANDING_CONTRACT, hashFile, keyFingerprint, signManifest, type LandingManifest } from "../cell/src/landing.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string, fallback?: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

/** Deployment data and build output. Everything here belongs to a machine, not to the artifact. */
const EXCLUDED = new Set(["node_modules", ".git", "out", "runs", "dist", ".claude"]);
// The vendored npm cache: opt-in, because it takes the artifact from about 110 KB to tens of megabytes and
// it is built for ONE platform. A closed contour needs it; every other target should not carry it.
const vendored = process.argv.includes("--vendor");
if (!vendored) EXCLUDED.add("vendor");
const EXCLUDED_FILE = /(\.env.*|.*\.sqlite(-wal|-shm)?|events\.jsonl|package-lock\.json)$/;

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

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (EXCLUDED_PATH.includes(relative(ROOT, full))) continue;
    if (entry.isDirectory()) walk(full, acc);
    else if (!EXCLUDED_FILE.test(entry.name)) acc.push(relative(ROOT, full));
  }
  return acc;
}

const version = arg("version") ?? (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
const outDir = resolve(arg("out", join(ROOT, "dist"))!);
const files = walk(ROOT).sort();
// Only the shipped workers: an example's manifest must not add its effects to the release.
const manifestFiles = files.filter((f) => f.startsWith(join("genome", "/")) && f.endsWith("cell.toml")).map((f) => join(ROOT, f));

const manifest: LandingManifest = {
  landing_contract: LANDING_CONTRACT,
  id: "stem-cell-organism",
  version,
  built_at: new Date().toISOString(),
  builder: process.env.USER ?? "unknown",
  commands: {
    // Dev dependencies are installed deliberately. A release is asked two questions on the target —
    // "would you work here", and in the clean room "are you still green" — and the things that answer
    // them are dev dependencies: tsx to run the TypeScript sources at all, tsc, the test runner. With
    // --omit=dev the health command itself does not run. Found in the clean room, which is the only
    // place where there is no developer checkout nearby to borrow a toolchain from.
    // Offline first when a cache was vendored: --offline forbids npm from reaching the network at all, so a
    // closed contour lands without a registry and a missing package fails here rather than half way in.
    install: vendored
      ? "npm install --offline --cache vendor/npm-cache --no-audit --no-fund"
      : "npm install --no-audit --no-fund",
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
    runtime: { node: ">=22", ...Object.fromEntries(manifestFiles.flatMap(readCommands).map((c) => [c, "on PATH"])) },
    // NAMES only. A value here would be a secret riding inside a public artefact.
    env: ["STEM_CELL_INSTANCE"],
    effects: [...new Set(manifestFiles.flatMap(readEffects))],
  },
  contents: files.map((path) => ({ path, ...hashFile(join(ROOT, path)) })),
};

// A deliberately dumb read of the manifests: pack must not import the manifest parser, or one cell
// that fails to parse would take the whole build down instead of being reported by the gate that
// exists for exactly that.
function readEffects(path: string): string[] {
  const m = /^effects\s*=\s*\[([^\]]*)\]/m.exec(readFileSync(path, "utf8"));
  return m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!) : [];
}

function readCommands(path: string): string[] {
  const m = /^commands\s*=\s*\[([^\]]*)\]/m.exec(readFileSync(path, "utf8"));
  return m ? [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!) : [];
}

const keyPath = process.env.STEM_CELL_SIGNING_KEY;
let final = manifest;
if (keyPath && existsSync(keyPath)) {
  const priv = readFileSync(keyPath, "utf8");
  const pubPath = `${keyPath}.pub`;
  final = signManifest(manifest, priv, existsSync(pubPath) ? keyFingerprint(readFileSync(pubPath, "utf8")) : undefined);
} else {
  console.warn("⚠️  built UNSIGNED — set STEM_CELL_SIGNING_KEY to a PEM ed25519 key to sign");
}

mkdirSync(outDir, { recursive: true });
const manifestPath = join(outDir, `landing-${version}.json`);
writeFileSync(manifestPath, JSON.stringify(final, null, 2));

const tarball = join(outDir, `stem-cell-${version}.tar.gz`);
const tar = spawnSync("tar", ["-czf", tarball, "-C", ROOT, ...files], { encoding: "utf8" });
if (tar.status !== 0) {
  console.error(`✗ tar failed: ${tar.stderr}`);
  process.exit(1);
}

const bytes = statSync(tarball).size;
console.log(
  `📦 ${files.length} files · ${(bytes / 1024).toFixed(0)} KB · ${final.signature ? `signed (${final.key_id ?? "no key id"})` : "UNSIGNED"}` +
    (vendored ? ` · vendored for ${process.platform}-${process.arch} (installs offline)` : ""),
);
console.log(`   ${tarball}`);
console.log(`   ${manifestPath}`);
