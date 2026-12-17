#!/usr/bin/env tsx
// Vendor the dependencies, so a landing works on a machine with no internet.
//
//   npx tsx scripts/vendor.ts            fill vendor/npm-cache from this project's lockfile
//   npx tsx scripts/vendor.ts --check    is it complete? (an offline install into a scratch dir)
//
// A closed contour is the normal case for the clients this is built for: the machine has the client's data
// on it precisely because it does not talk to the internet. Every landing so far has run `npm install`,
// which means every landing so far has quietly required a registry.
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
// The check is the interesting half: `npm install --offline` FAILS if anything is missing from the cache,
// so "the vendor is complete" is a command that passes, not a claim in a README.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = join(ROOT, "vendor", "npm-cache");
const check = process.argv.includes("--check");

const run = (args: string[], cwd: string): { ok: boolean; out: string } => {
  const r = spawnSync("npm", args, { cwd, encoding: "utf8", timeout: 10 * 60_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

/** A scratch project with the same dependencies, so nothing here touches this checkout's node_modules. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "sc3-vendor-"));
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, unknown>;
  // the workspaces are ours and are not fetched from anywhere; what needs vendoring is what comes from a
  // registry, which is the dependency lists plus everything they pull in
  const deps: Record<string, string> = {};
  for (const wsPath of ["package.json", "cell/package.json", "medium/package.json"]) {
    const ws = JSON.parse(readFileSync(join(ROOT, wsPath), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    for (const [name, range] of Object.entries({ ...ws.dependencies, ...ws.devDependencies })) {
      if (range === "*") continue; // a workspace sibling: it is in the package already
      deps[name] = range;
    }
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "vendor-probe", private: true, version: "0.0.0", dependencies: deps }, null, 2));
  return dir;
}

if (check) {
  if (!existsSync(CACHE)) {
    console.error(`✗ no vendor cache at ${CACHE} — run: npx tsx scripts/vendor.ts`);
    process.exit(1);
  }
  const dir = scratch();
  // --offline forbids npm from reaching the network AT ALL, so this either resolves everything from the
  // cache or fails naming what is missing. That is the whole test.
  const res = run(["install", "--offline", "--cache", CACHE, "--no-audit", "--no-fund", "--silent"], dir);
  const installed = existsSync(join(dir, "node_modules"));
  rmSync(dir, { recursive: true, force: true });
  if (!res.ok || !installed) {
    console.error(`❌ the vendor cache is incomplete for this platform:\n${res.out.split("\n").slice(-12).join("\n")}`);
    process.exit(1);
  }
  console.log("✅ an offline install resolves entirely from vendor/npm-cache");
  process.exit(0);
}

mkdirSync(CACHE, { recursive: true });
const dir = scratch();
console.log("· filling vendor/npm-cache from the dependency lists (this one time needs the network)");
const fill = run(["install", "--cache", CACHE, "--no-audit", "--no-fund", "--silent"], dir);
rmSync(dir, { recursive: true, force: true });
if (!fill.ok) {
  console.error(`✗ could not fetch the dependencies:\n${fill.out.split("\n").slice(-12).join("\n")}`);
  process.exit(1);
}

const du = spawnSync("du", ["-sh", CACHE], { encoding: "utf8" });
console.log(`📦 vendor/npm-cache ${du.stdout?.trim().split("\t")[0] ?? "?"} · platform ${process.platform}-${process.arch}`);
console.log(`   verify:  npx tsx scripts/vendor.ts --check`);
console.log(`   ship it: npx tsx scripts/pack.ts --vendor    (a plain build leaves it out — see the header)`);
