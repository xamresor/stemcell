// `health`: would every worker run here? The landing gate asks exactly this before it switches a release.
import { spawnSync } from "node:child_process";
import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import type { Medium } from "@stem-cell/medium";
import { ownGenomeDir } from "../../cell/src/genomes.js";
import { checkCell, renderHealth } from "../../cell/src/health.js";
import { checkPin } from "../../cell/src/landing.js";
import { loadManifest, type CellManifest } from "../../cell/src/manifest.js";
import { registryDrift } from "../../cell/src/registry.js";
import { loadSandboxPolicy } from "../../cell/src/sandbox.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, cellNames, found, grants, open, registry, rootOf } from "./context.js";

/** Each part prints its own lines and says whether it was fine. */
function pinHolds(pin: ReturnType<typeof checkPin>): boolean {
  let red = false;
  // The pin, first. The manifest's hashes were checked once, at landing; what happens afterwards
  // is not an attack but a well-meant edit over ssh that nobody records. Say plainly what this
  // catches: accidents. On a machine whose owner is not us there is no protection from the
  // owner, and a check they can switch off is not a lock (docs/LAYERS.md R6).
  if (pin.otherRelease) {
    // A pin describes one release. Saying so beats reporting every new file of a new version as drift.
    console.log(`· pinned for ${pin.forVersion}, and this tree is ${pin.version} — the pin says nothing about it until this release is switched to`);
  } else if (!pin.pinned) console.log("· not pinned — this tree was not landed, so drift cannot be detected");
  else if (pin.drift.length) {
    console.log(`❌ pin ${pin.version} — ${pin.drift.length} file(s) differ from what was landed:`);
    for (const d of pin.drift.slice(0, 10)) {
      const why =
        d.problem === "appeared"
          ? "appeared after the landing and nothing vouches for it"
          : d.problem;
      console.log(`    ✗ ${d.path} — ${why}`);
    }
    red = true;
  } else {
    const forged = pin.appeared.filter((a) => a.signedBy);
    console.log(
      `· pin ${pin.version} intact` +
        (forged.length ? ` · ${forged.length} file(s) forged here and signed by this instance: ${forged.slice(0, 3).map((a) => a.path).join(", ")}${forged.length > 3 ? "…" : ""}` : ""),
    );
  }
  return !red;
}

function registryHolds(manifests: CellManifest[]): boolean {
  let red = false;
  // The routing table, second. A stale registry is the one failure that keeps every green light
  // green: manifests parse, cells boot, probes pass, and envelopes quietly stop arriving.
  if (!registry) console.log("· no registry — run: npx tsx scripts/gen-catalog.ts");
  else {
    const drift = registryDrift(registry.all(), manifests);
    if (drift.length) {
      console.log(`❌ registry disagrees with the manifests — delivery would break silently:`);
      for (const d of drift) console.log(`    ✗ ${d.cell}: ${d.problem}`);
      red = true;
    } else console.log(`· registry matches ${manifests.length} manifest(s)`);
  }
  return !red;
}

/** Under this a write fails soon. A full disk loses no message (npm run stress), but nothing runs until there is room. */
const LEAST_FREE = 64 * 2 ** 20;

export function roomLeft(freeBytes: number): { ok: boolean; line: string } {
  const size = freeBytes < 2 ** 30 ? `${Math.floor(freeBytes / 2 ** 20)} MB` : `${(freeBytes / 2 ** 30).toFixed(1)} GB`;
  if (freeBytes < LEAST_FREE) return { ok: false, line: `❌ only ${size} free where this instance keeps its queue and its journal — make room, or the workers stop` };
  return { ok: true, line: `· ${size} free for the queue, the journal and the records` };
}

function diskHolds(): boolean {
  const at = statfsSync(INSTANCE);
  const room = roomLeft(at.bavail * at.bsize);
  console.log(room.line);
  return room.ok;
}

/** Off is a choice, and not a red line. But a choice nobody knows about is not one (docs/LAYERS.md, cell/src/sandbox.ts). */
function showJail(): void {
  if (loadSandboxPolicy(ROOT, INSTANCE).mode !== "off") return;
  // asked to start something, because an installed bubblewrap may still be forbidden by the system
  const works = spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;
  console.log(
    "· the jail is off: a worker's process may read and write whatever you may" +
      (works ? `. It works on this machine: "sandbox": {"mode": "bwrap"} in ${join(INSTANCE, "out", "config", "organism.json")} puts every \`stem-cell cell\` process into it` : ", and bubblewrap, which makes it, does not run here"),
  );
}

function showWindows(manifests: CellManifest[]): void {
  // Which windows are actually up. Information, never a verdict: a cell that is not running is not
  // unhealthy, it is stopped — and "would every cell work here" is a different question from "is
  // anything running right now". Once a cell can be its own process, though, somebody has to be able
  // to ask the second one, and health is where they will look.
  const windows = manifests.filter((mf) => mf.serve).map((mf) => mf.name);
  const live = windows.filter((n) => existsSync(join(INSTANCE, "out", "sockets", `${n}.sock`)));
  if (windows.length) {
    console.log(
      live.length
        ? `· windows running as their own process: ${live.join(", ")}${live.length < windows.length ? ` · not running: ${windows.filter((n) => !live.includes(n)).join(", ")}` : ""}`
        : "· no cell is running as its own process (single-process mode, or nothing started)",
    );
  }
}

export async function health(m: Medium, args: Args): Promise<number> {
  const pin = checkPin(INSTANCE, ROOT);
  const manifests = cellNames.map((n) => loadManifest(join(rootOf(n), "cell.toml")));
  let worst = [pinHolds(pin), registryHolds(manifests), diskHolds()].every(Boolean) ? 0 : 1;
  showJail();
  showWindows(manifests);

  // `health <cell>...` checks only those workers: a fresh clone ships 35, and the ones that need a
  // grant, a path or an account stay red until this machine gives them one. That is not a broken install.
  const only = args.names;
  const unknown = only.filter((n) => !cellNames.includes(n) && !found.broken.some((b) => b.name === n));
  if (unknown.length) throw new Error(`no such worker: ${unknown.join(", ")} — the workers are in genome/ and ${ownGenomeDir(INSTANCE)}/`);
  const own = found.cells.filter((c) => c.own);
  if (own.length) console.log(`· ${own.length} worker(s) of this machine, from ${ownGenomeDir(INSTANCE)}: ${own.map((c) => c.name).join(", ")}`);
  for (const b of found.broken.filter((x) => !only.length || only.includes(x.name))) {
    console.log(`❌ ${b.name}\n    ✗ ${b.root}: ${b.problem}`);
    worst = 1;
  }
  for (const name of only.length ? only.filter((n) => cellNames.includes(n)) : cellNames) {
    const manifest = loadManifest(join(rootOf(name), "cell.toml"));
    // open() applies the boot gate, so a cell whose effects are not granted fails here rather
    // than reporting healthy and dying on its first envelope
    let cell;
    try {
      cell = await open(name, m);
    } catch (e) {
      console.log(`❌ ${name}\n    ✗ boot gate — ${e instanceof Error ? e.message : String(e)}`);
      worst = 1;
      continue;
    }
    const report = await checkCell({
      manifest,
      config: cell.config,
      paths: cell.paths,
      enabled: cell.enabled,
      grants,
      delivery: m.delivery,
    });
    console.log(renderHealth(report));
    if (!report.ok) worst = 1;
  }
  if (worst === 0) console.log("\n✅ healthy");
  else if (!pin.pinned) {
    // Not landed: this is a checkout, and nothing was about to be switched. Say what a red line means here.
    console.log("\n❌ not healthy — on a fresh checkout the workers that need a grant, a path or an account stay red;");
    console.log("   check the ones you use: stem-cell health <cell>, or see it work: npm run try");
  } else console.log("\n❌ not healthy — nothing was switched over");
  return worst;
}
