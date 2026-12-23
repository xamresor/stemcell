// `health`: would every worker run here? The landing gate asks exactly this before it switches a release.
import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import type { Medium } from "@stem-cell/medium";
import { ownGenomeDir } from "../../cell/src/genomes.js";
import { checkCell, renderHealth } from "../../cell/src/health.js";
import { checkPin } from "../../cell/src/landing.js";
import { loadManifest, type CellManifest } from "../../cell/src/manifest.js";
import { registryDrift } from "../../cell/src/registry.js";
import { NO_JAIL, canJail, loadSandboxPolicy } from "../../cell/src/sandbox.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, cellNames, connections, found, grants, modelList, open, registry, rootOf } from "./context.js";
import { partnersHold } from "./partner.js";
import { placesHold } from "./place.js";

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

/**
 * Off is a choice, and not a red line. But a choice nobody knows about is not one (docs/LAYERS.md, cell/src/sandbox.ts).
 * A jail that is wanted and does not stand is red: no worker would start.
 */
function jailHolds(): boolean {
  const works = canJail();
  if (loadSandboxPolicy(ROOT, INSTANCE).mode !== "off") {
    if (!works) console.log(`❌ ${NO_JAIL}`);
    return works;
  }
  console.log(
    "· the jail is off: a worker's process may read and write whatever you may" +
      (works ? `. It works on this machine: "sandbox": {"mode": "bwrap"} in ${join(INSTANCE, "out", "config", "organism.json")} puts every worker into it` : ", and bubblewrap, which makes it, does not run here"),
  );
  return true;
}

/** No model is a choice; a list that cannot be read is not. */
function modelsHold(): boolean {
  const { list, problem } = modelList();
  if (problem) console.log(`❌ ${problem}`);
  else if (list!.names().length) console.log(`· ${list!.names().length} model(s) in the list${list!.default !== undefined ? `, and ${list!.default} answers for everybody` : ", and none is chosen (stem-cell models use <name>)"}`);
  return !problem;
}

function servicesHold(): boolean {
  const list = connections();
  if (list.problem) console.log(`❌ ${list.problem}`);
  else if (list.names().length) {
    const waits = list.names().flatMap((n) => list.unset(n).map((v) => `${n} waits for ${v} (stem-cell secret ${v})`));
    console.log(`· ${list.names().length} outside service(s) connected${waits.length ? `; ${waits.join("; ")}` : ""}`);
  }
  return !list.problem;
}

function addressesHold(): boolean {
  const said = [placesHold(), partnersHold()].filter((x) => x !== undefined);
  for (const { ok, line } of said) console.log(`${ok ? "·" : "❌"} ${line}`);
  return said.every((x) => x.ok);
}

/** Work that comes back by itself. A person who sees an empty queue would think that a letter was lost. */
function showWaiting(m: Medium): void {
  const waits = cellNames.map((n) => ({ n, ...m.delivery.waiting(n) })).filter((w) => w.count);
  const next = Math.min(...waits.map((w) => w.nextMs ?? Infinity));
  if (waits.length) console.log(`· ${waits.reduce((sum, w) => sum + w.count, 0)} message(s) wait for their time (${waits.map((w) => w.n).join(", ")}), the next one until ${new Date(next).toISOString().slice(0, 16).replace("T", " ")} UTC`);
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
  let worst = [pinHolds(pin), registryHolds(manifests), diskHolds(), modelsHold(), servicesHold(), addressesHold(), jailHolds()].every(Boolean) ? 0 : 1;
  showWindows(manifests);
  showWaiting(m);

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
  const off: string[] = [];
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
    if (!cell.enabled && !only.length) {
      off.push(name);
      continue;
    }
    const report = await checkCell({
      manifest,
      config: cell.config,
      paths: cell.paths,
      enabled: cell.enabled,
      grants,
      delivery: m.delivery,
      tools: connections(),
    });
    console.log(renderHealth(report));
    if (!report.ok) worst = 1;
  }
  if (off.length) console.log(`· ${off.length} worker(s) are off here: ${off.join(", ")}`);
  if (worst === 0) console.log("\n✅ healthy");
  else if (!pin.pinned) {
    // Not landed: this is a checkout, and nothing was about to be switched. Say what a red line means here.
    console.log("\n❌ not healthy — on a fresh checkout the workers that need a grant, a path or an account stay red;");
    console.log("   check the ones you use: stem-cell health <cell>, or see it work: npm run try");
  } else console.log("\n❌ not healthy — nothing was switched over");
  return worst;
}
