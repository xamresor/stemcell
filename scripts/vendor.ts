#!/usr/bin/env tsx
// Vendor the dependencies, so a landing works on a machine with no internet.
//
//   npx tsx scripts/vendor.ts            fill vendor/npm-cache from this project's lockfile
//   npx tsx scripts/vendor.ts --check    is it complete? (an offline install into a scratch dir)
//
// A closed contour is the normal case for the clients this is built for: the machine has the client's data
// on it precisely because it does not talk to the internet. A plain landing runs
// `npm ci`, and that quietly requires a registry.
//
// Two things about this are honest costs rather than details:
//
//   · IT IS OPT-IN. `pack --vendor` includes the cache; a plain build does not. The artifact goes from
//     about 110 KB to tens of megabytes, and paying that on every build to help the rare offline target
//     would be the wrong default.
//   · IT IS PLATFORM-TARGETED. esbuild (under tsx) ships a native binary per platform, so a cache built on
//     linux-x64 installs on linux-x64. Vendoring for a different target means running this on that target,
//     and `--check` is what tells you rather than the client's first landing.
//
// The check is the interesting half: `npm ci --offline` FAILS if anything is missing from the cache,
// so "the vendor is complete" is a command that passes, not a claim in a README.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = join(ROOT, "vendor", "npm-cache");

const run = (args: string[], cwd: string): { ok: boolean; out: string } => {
  const r = spawnSync("npm", args, { cwd, encoding: "utf8", timeout: 10 * 60_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

/**
 * This project as npm sees it — the lockfile and every package.json, and nothing else — in a folder of its
 * own, so nothing here touches this checkout's node_modules. Built from the lockfile, because that is what the
 * landing installs from: a cache filled from version RANGES can hold a newer library than the one asked for.
 */
export function scratchProject(root: string): string {
  const dir = mkdtempSync(join(tmpdir(), "sc3-vendor-"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as { packages: Record<string, unknown> };
  copyFileSync(join(root, "package-lock.json"), join(dir, "package-lock.json"));
  for (const at of Object.keys(lock.packages).filter((p) => !p.includes("node_modules"))) {
    mkdirSync(join(dir, at), { recursive: true });
    copyFileSync(join(root, at, "package.json"), join(dir, at, "package.json"));
  }
  return dir;
}

/** `npm ci` in a scratch project; the last lines npm said, when it failed. */
function install(...how: string[]): string | undefined {
  const dir = scratchProject(ROOT);
  try {
    const res = run(["ci", ...how, "--cache", CACHE, "--no-audit", "--no-fund", "--silent"], dir);
    return res.ok && existsSync(join(dir, "node_modules")) ? undefined : res.out.split("\n").slice(-12).join("\n") || "npm said nothing";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function check(): number {
  if (!existsSync(CACHE)) {
    console.error(`✗ no vendor cache at ${CACHE} — run: npx tsx scripts/vendor.ts`);
    return 1;
  }
  // --offline forbids npm from reaching the network AT ALL, so this either resolves everything from the
  // cache or fails naming what is missing. That is the whole test.
  const problem = install("--offline");
  if (problem) console.error(`❌ the vendor cache is incomplete for this platform:\n${problem}`);
  else console.log("✅ an offline install resolves entirely from vendor/npm-cache");
  return problem ? 1 : 0;
}

function fill(): number {
  mkdirSync(CACHE, { recursive: true });
  console.log("· filling vendor/npm-cache from the lockfile (this one time needs the network)");
  const problem = install();
  if (problem) {
    console.error(`✗ could not fetch the dependencies:\n${problem}`);
    return 1;
  }
  const du = spawnSync("du", ["-sh", CACHE], { encoding: "utf8" });
  console.log(`📦 vendor/npm-cache ${du.stdout?.trim().split("\t")[0] ?? "?"} · platform ${process.platform}-${process.arch}`);
  console.log(`   verify:  npx tsx scripts/vendor.ts --check`);
  console.log(`   ship it: npx tsx scripts/pack.ts --vendor    (a plain build leaves it out — see the header)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(process.argv.includes("--check") ? check() : fill());
