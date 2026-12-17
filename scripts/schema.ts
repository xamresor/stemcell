#!/usr/bin/env tsx
// The schema of the stores that outlive a release — read it, step it up, step it down.
//
//   npx tsx scripts/schema.ts --instance ~/stem-cell/state              # what is where
//   npx tsx scripts/schema.ts --instance ~/stem-cell/state --up         # bring every store to this release's top
//   npx tsx scripts/schema.ts --instance ~/stem-cell/state --down-to 1  # before rolling back to an older release
//   npx tsx scripts/schema.ts --instance … --down-to bus=1,budget=2     # …or per store, when the ladders differ
//   npx tsx scripts/schema.ts --wanted                                  # what this release's ladders top out at
//
// `--wanted` exists so a rollback does not have to guess. land.ts asks the release it is rolling BACK
// TO what schema it can read, then asks the release it is rolling back FROM to step down to that — the
// newer one is the only code that knows what its own migration did, and it is still on disk.
//
// Nothing here constructs a Spool or a Ledger. A constructor that migrates on open is exactly the
// thing you cannot use to migrate down.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { openDatabase } from "../medium/src/sqlite.js";
import { LADDERS, migrate, schemaVersion } from "../medium/src/migrate.js";

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

if (process.argv.includes("--wanted")) {
  // one line per store, "<label> <top>", so a shell can read it without a JSON parser
  for (const { label, ladder } of LADDERS) console.log(`${label} ${ladder.length}`);
  process.exit(0);
}

const instance = resolve(arg("instance") ?? process.env.STEM_CELL_INSTANCE ?? ".");
const out = join(instance, "out");
const downTo = arg("down-to");
const up = process.argv.includes("--up");

if (downTo !== undefined && up) {
  console.error("✗ --up and --down-to are opposite directions; pick one");
  process.exit(2);
}

/**
 * `--down-to` is either one number for every store, or `label=n` pairs — because two stores can be on
 * different rungs, and a rollback has to put each one where the OLDER release can read it. A store the
 * pairs do not mention is left exactly where it is; silently stepping a store nobody asked about is how
 * a rollback loses data it was never meant to touch.
 */
function wantedFor(label: string, spec: string, at: number): number {
  if (!spec.includes("=")) return Number(spec);
  for (const pair of spec.split(",")) {
    const [k, v] = pair.split("=");
    if (k?.trim() === label) return Number(v);
  }
  return at;
}

let failed = false;
for (const { file, label, ladder } of LADDERS) {
  const path = join(out, file);
  if (!existsSync(path)) {
    console.log(`  ${label.padEnd(8)} —      (no ${file} yet; it is created at the top on first open)`);
    continue;
  }
  const db = openDatabase(path);
  try {
    const at = schemaVersion(db);
    if (downTo === undefined && !up) {
      const top = ladder.length;
      const note = at === top ? "current" : at < top ? `BEHIND — this release wants ${top}` : `AHEAD of this release (${top}) — written by a newer one`;
      console.log(`  ${label.padEnd(8)} ${String(at).padEnd(6)} ${note}`);
      continue;
    }
    const target = downTo === undefined ? ladder.length : wantedFor(label, downTo, at);
    if (!Number.isInteger(target)) throw new Error(`--down-to must be an integer or label=n pairs, got ${downTo}`);
    const res = migrate(db, ladder, { label, target });
    if (res.from === res.to) console.log(`  ${label.padEnd(8)} ${res.to} (unchanged)`);
    else console.log(`  ${label.padEnd(8)} ${res.from} → ${res.to}`);
  } catch (e) {
    console.error(`  ✗ ${label}: ${(e as Error).message}`);
    failed = true;
  } finally {
    db.close();
  }
}

process.exit(failed ? 1 : 0);
