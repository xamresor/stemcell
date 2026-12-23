// `up`: the pages, the queue and the clock in one command, for a container or a machine without systemd.
//
// It does what the units do (scripts/systemd/): starts the console and the pump, starts them again when one ends, and
// once a minute looks at the schedule and at who has stopped beating. When another release goes live, or somebody says
// `stem-cell reload`, all of them start anew. The two doors that other people reach open only when they are named.
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Medium } from "@stem-cell/medium";
import type { Args } from "./args.js";
import { GIVEN_ENV, INSTANCE } from "./context.js";
import { ended, whenAskedToStop } from "./own-process.js";
import { liveRelease } from "./pump.js";

const AGAIN_MS = 5000;
const EVERY_MS = 60_000;
/** The reload hook of a machine without systemd touches this file (scripts/install.ts). */
const RELOAD_WANTED = join(INSTANCE, "out", "reload-wanted");
const DOORS = ["view", "partner"];

const wantedAt = (): number => statSync(RELOAD_WANTED, { throwIfNoEntry: false })?.mtimeMs ?? 0;
/** What a process was started with. When this changes, it is out of date. */
const now = (): string => `${liveRelease()} ${wantedAt()}`;

export async function up(m: Medium, args: Args): Promise<number> {
  const port = args.number("port");
  const doors = args.list("door");
  const odd = doors.find((d) => !DOORS.includes(d));
  if (odd !== undefined) throw new Error(`there is no door "${odd}": --door ${DOORS.join(" or --door ")}`);
  const running = new Set<ChildProcess>();
  let stopping = false;
  const endAll = (): void => running.forEach((c) => void c.kill("SIGTERM"));

  const start = async (...argv: string[]): Promise<void> => {
    const root = liveRelease();
    // without what this process read from .env, so that the new one reads what stands there now
    const child = spawn(process.execPath, [...process.execArgv, join(root, "scripts", "stem-cell.ts"), ...argv], { cwd: root, stdio: ["ignore", "inherit", "inherit"], env: { ...GIVEN_ENV, STEM_CELL_INSTANCE: INSTANCE } });
    running.add(child);
    await ended(child).catch((e: Error) => console.error(`✗ ${argv[0]}: ${e.message}`));
    running.delete(child);
  };
  const keep = async (...argv: string[]): Promise<void> => {
    while (!stopping) {
      const then = now();
      await start(...argv);
      if (!stopping && now() === then) await m.clock.sleep(AGAIN_MS);
    }
  };

  whenAskedToStop(() => {
    stopping = true;
    endAll();
  });
  const kept = [keep("console", ...(port === undefined ? [] : ["--port", String(port)])), keep("pump", "--stay", "--max", "50"), ...doors.map((d) => keep(d, "door"))];
  let [seen, looked] = [now(), m.clock.now()];
  while (!stopping) {
    await m.clock.sleep(500);
    if (now() !== seen) {
      seen = now();
      endAll();
    }
    if (m.clock.now() - looked < EVERY_MS) continue;
    looked = m.clock.now();
    void start("due").then(() => start("supervise"));
  }
  await Promise.all(kept);
  return 0;
}
