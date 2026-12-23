// A small organism on disk for the tests that need whole runs: stores that a clock drives, and cells written in place.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, MemoryDelivery, MemoryJournal, fixedClock, type Medium, type ModelCall, type ModelPort, type ModelResult } from "@stem-cell/medium";
import { makeEnvelope } from "../src/envelope.js";
import { Cell, type OpenOptions } from "../src/runtime.js";

export type TestMedium = Medium & { clock: ReturnType<typeof fixedClock>; budget: Ledger };

export interface Organism {
  root: string;
  medium: TestMedium;
  write(name: string, toml: string, files?: Record<string, string>, config?: unknown): void;
  /** the cell as a process would open it; `over` swaps ports, as another process on the same stores would have them */
  open(name: string, over?: Partial<Medium>, o?: Partial<OpenOptions>): Promise<Cell>;
  ask(cell: Cell, key: string, payload?: Record<string, unknown>): void;
  cleanup(): void;
}

export function organism(limitUsd = 10): Organism {
  const root = mkdtempSync(join(tmpdir(), "sc3-whole-"));
  const clock = fixedClock();
  const medium: TestMedium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd, clock }),
    clock,
  };
  return {
    root,
    medium,
    write(name, toml, files = {}, config = {}) {
      const dir = join(root, "genome", name);
      mkdirSync(join(dir, "steps"), { recursive: true });
      writeFileSync(join(dir, "cell.toml"), toml);
      writeFileSync(join(dir, "config.json"), JSON.stringify(config));
      for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body);
    },
    open: (name, over = {}, o = {}) => Cell.open({ cellRoot: join(root, "genome", name), medium: { ...medium, ...over }, ...o }),
    ask(cell, key, payload = {}) {
      const env = makeEnvelope({ type: "task.demo.asked", payload, source: "test", idempotencyKey: key, now: () => clock.now() });
      if (!cell.offer(env).accepted) throw new Error(`the test's own message ${key} was refused`);
    },
    cleanup() {
      medium.budget.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A model that is a function, and remembers what it was asked. */
export function model(answer: (c: ModelCall, n: number) => ModelResult | Promise<ModelResult>, over: Partial<ModelPort> = {}): ModelPort & { calls: ModelCall[] } {
  const calls: ModelCall[] = [];
  return {
    name: "test",
    calls,
    call: async (c) => {
      calls.push(c);
      return answer(c, calls.length);
    },
    ...over,
  };
}

/** A worker that thinks: `steps` is the TOML of its steps. */
export const thinker = (steps: string, o: { name?: string; cap?: number; head?: string } = {}): string => `
name = "${o.name ?? "thinker"}"
domain = "demo"
workflow = "think"
consumes = ["task.demo.asked"]
produces = []
queue_limit = 50
max_runs_per_hour = 1000
needs = ["delivery", "journal", "budget", "clock", "model"]
${o.head ?? ""}

[budget]
max_usd_per_run = ${o.cap ?? 1}
${steps}`;

export const ai = (name: string, prompt = "think"): string => `
[[steps]]
name = "${name}"
executor = "ai"
prompt = "${prompt}"
`;

export const code = (name: string, extra = ""): string => `
[[steps]]
name = "${name}"
executor = "code"
module = "steps/${name}.mjs"
${extra}
`;
