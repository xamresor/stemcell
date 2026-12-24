// `pump`: the workers take what waits for them. Once, or for as long as this process lives.
//
// WHY `--stay` (2026-12-23). The unit used to start the whole command again every five seconds, and every worker ran
// inside it: a new node each time with nothing to do, no jail, and one slow model held up everybody else. Now one small
// process sleeps beside the queue and starts a worker in a process of its own when there is something for it.
//
// The start of a process takes most of a second. A worker that has to answer at once stays in memory instead, with
// `stem-cell cell <name>`, and this one leaves its messages to it. One that watches a place outside has to stay, so this
// process starts it, and starts it anew when it is gone, hangs, or its settings have changed (2026-12-24).
import type { ChildProcess } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Medium } from "@stem-cell/medium";
import { BUSY_LIMIT_MS, Liveness, copiesOf, type Liveliness } from "../../cell/src/liveness.js";
import { loadLayeredConfig } from "../../cell/src/config.js";
import { loadManifest } from "../../cell/src/manifest.js";
import { priceText, type Spend } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, cellNames, isOn, open, rootOf } from "./context.js";
import { askToStop, ended, forgetForeign, goIntoJail, startWorkers, wantsJail, whenAskedToStop } from "./own-process.js";
import { Sleeper } from "./sleeper.js";

const AT_ONCE = 4;
/** A worker that could not start or broke its process: soon enough to notice a repair, and not every second. */
const REST_MS = 60_000;
/** After this long a worker's process takes no new message, so one with a long queue ends and can be judged by the clock. */
const SHIFT_MS = 5 * 60_000;

/** " · $0.021", " · on plan", or nothing at all when no model was asked. */
export const price = (s: Spend): string => (priceText(s) ? ` · ${priceText(s)}` : "");

export async function pump(m: Medium, args: Args): Promise<number> {
  // A misspelled name used to fall through to "every worker", which spends money on a typo.
  const asked = args.names[0];
  if (asked !== undefined && !cellNames.includes(asked)) throw new Error(`no such worker: ${asked}`);
  const max = args.number("max") ?? 10;
  if (args.has("stay")) {
    if (asked !== undefined) throw new Error(`--stay is for all the workers; one of them stays with: stem-cell cell ${asked}`);
    return stay(m, max);
  }
  if (!wantsJail()) {
    if (asked !== undefined) forgetForeign([asked]);
    return here(m, asked === undefined ? cellNames : [asked], max);
  }
  if (asked !== undefined) return goIntoJail([asked]);
  const worked: number[] = [];
  for (const name of cellNames) {
    if (!m.delivery.ready().includes(name)) continue;
    if (isOn(name)) worked.push(await ended(startWorkers([name], pumping(name, max))));
    else await settle(name, m, max);
  }
  if (worked.length) tellWhoIsOff(m, cellNames); // whoever has worked has told the rest itself
  else tellTheEnd(m, 0, cellNames);
  return Math.max(0, ...worked);
}

/** One that is switched off runs nothing: its messages wait, and its old ticks are settled (runtime.ts, postpone). */
const settle = async (name: string, m: Medium, max: number): Promise<void> => void (await (await open(name, m)).pump(max));

function tellTheEnd(m: Medium, handled: number, names: string[]): void {
  const waits = names.filter(isOn).reduce((n, name) => n + m.delivery.depth(name), 0);
  const off = names.some((n) => !isOn(n) && m.delivery.depth(n) > 0);
  if (handled || !(waits || off)) console.log(handled ? `\n${handled} message(s) handled` : "\nnothing was waiting");
  if (waits) console.log(`${handled ? "" : "\n"}${waits} message(s) wait in the queue; stem-cell inbox says when they wait for money or for the model`);
  tellWhoIsOff(m, names);
}

function tellWhoIsOff(m: Medium, names: string[]): void {
  const off = names.filter((n) => !isOn(n) && m.delivery.depth(n) > 0);
  if (off.length) console.log(`· ${off.join(", ")}: off here, and what has come for them waits`);
}

const pumping = (name: string, max: number): string[] => ["pump", name, "--max", String(max)];

/** In this process, one worker after the other. Asked to stop, it finishes the message it is at. */
async function here(m: Medium, names: string[], max: number): Promise<number> {
  let running = true;
  whenAskedToStop(() => (running = false));
  const until = m.clock.now() + SHIFT_MS;
  // asked by a worker that sits and listens to the outside: does anybody wait for this process?
  const hurry = (): boolean => !running || m.delivery.ready().some((n) => names.includes(n));
  let handled = 0;
  for (const name of names) {
    // `pump` with no name walks every worker. One that this machine has not granted its effects
    // must not stop the others: on a fresh clone that turned the plain `pump` into exit 1
    // (found by a clean-room agent, 2026-12-19). Named, it still fails loudly.
    let cell;
    try {
      cell = await open(name, m, { hurry });
    } catch (e) {
      if (names.length === 1) throw e;
      console.log(`  · ${name}: not opened here — ${(e instanceof Error ? e.message : String(e)).split(" — ")[0]!.replace(`${name}: `, "")}`);
      continue;
    }
    if (names.length > 1 && !isOn(name)) {
      await cell.pump(max);
      continue;
    }
    for (let left = max; left > 0 && running && (names.length > 1 || m.clock.now() < until); left--) {
      const receipts = await cell.pump(1);
      for (const r of receipts) console.log(`  ${name}: ${r.status}${price(r)}${r.error ? ` — ${r.error}` : ""}`);
      const done = receipts.filter((r) => !r.deferred).length;
      handled += done;
      if (!done) break;
    }
  }
  tellTheEnd(m, handled, names);
  return 0;
}

/** On an installed machine, the release that is live now. It may not be the one this process was started from. */
export function liveRelease(): string {
  const releases = dirname(ROOT);
  const current = join(releases, "..", "current");
  return basename(releases) === "releases" && existsSync(current) ? realpathSync(current) : ROOT;
}

/** Sits a copy of this worker in memory, and how is it? */
const copyIs = (name: string, state: Liveliness): boolean => copiesOf(INSTANCE, Date.now()).some((c) => c.role === "cell" && c.id.startsWith(`${name}:`) && c.state === state);
/** One that hangs does not count: its messages must not wait for it. */
const isAttended = (name: string): boolean => copyIs(name, "alive");

const settingsNow = (name: string): string => JSON.stringify(loadLayeredConfig(ROOT, rootOf(name), {}, { cellName: name, instanceRoot: INSTANCE }));

async function stay(m: Medium, max: number): Promise<number> {
  const alive = new Liveness(INSTANCE, "pump", "pump");
  const working = new Map<string, { child: ChildProcess; since: number }>();
  const watchers = new Map<string, { child: ChildProcess; settings: string }>();
  const withEyes = cellNames.filter((n) => loadManifest(join(rootOf(n), "cell.toml")).watch);
  const rests = new Map<string, number>();
  const isResting = (name: string): boolean => m.clock.now() < (rests.get(name) ?? 0);
  const sleeper = new Sleeper(m.delivery, m.clock);
  let running = true;
  whenAskedToStop(() => {
    running = false;
    sleeper.ring();
  });
  console.log(`· the queue is watched${wantsJail() ? ", and every worker runs in the jail" : ""}`);

  const start = (name: string, argv: string[], began: (child: ChildProcess) => void, gone: () => void): void => {
    const over = (trouble?: string): void => {
      gone();
      sleeper.ring();
      if (!trouble) return;
      rests.set(name, m.clock.now() + REST_MS);
      console.error(`✗ ${name}: ${trouble}; next try in a minute`);
    };
    try {
      const child = startWorkers([name], argv);
      began(child);
      ended(child).then((code) => over(code ? `its process ended with ${code}` : undefined), (e: Error) => over(e.message));
    } catch (e) {
      over((e as Error).message);
    }
  };
  const begin = (name: string): void => start(name, pumping(name, max), (child) => working.set(name, { child, since: m.clock.now() }), () => working.delete(name));

  const keepWatching = (): void => {
    for (const name of withEyes) {
      const now = watchers.get(name);
      if (!now) {
        if (!isOn(name) || isResting(name) || isAttended(name)) continue;
        const settings = settingsNow(name);
        start(name, ["cell", name], (child) => watchers.set(name, { child, settings }), () => watchers.delete(name));
      } else if (settingsNow(name) !== now.settings) askToStop(now.child);
      else if (copyIs(name, "silent")) process.kill(-now.child.pid!, "SIGKILL");
    }
  };

  while (running) {
    if (liveRelease() !== ROOT) {
      console.log("· another release is live now: this process ends, so that the new one is started");
      break;
    }
    keepWatching();
    for (const name of m.delivery.ready()) {
      if (working.size >= AT_ONCE) break;
      if (working.has(name) || isResting(name) || !cellNames.includes(name) || isAttended(name)) continue;
      if (isOn(name)) begin(name);
      else await settle(name, m, max);
    }
    // no message may take longer than BUSY_LIMIT_MS, so whoever is still there after that hangs, and holds up a place
    for (const { child, since } of working.values()) if (m.clock.now() - since > SHIFT_MS + BUSY_LIMIT_MS) process.kill(-child.pid!, "SIGKILL");
    alive.beat();
    await sleeper.sleep(Math.min(...[...rests.values()].filter((at) => at > m.clock.now())));
  }
  sleeper.close();
  for (const { child } of [...working.values(), ...watchers.values()]) askToStop(child);
  while (working.size || watchers.size) await m.clock.sleep(100);
  alive.stop();
  return 0;
}
