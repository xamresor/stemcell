// One machine of an example: a folder of its own with its workers, its settings and its queue. Everything goes through the
// command that a person types, in processes of their own, and nothing here reaches into the engine.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { collect } from "@stem-cell/medium";
import { canJail } from "../cell/src/sandbox.js";

const ROOT = resolve(import.meta.dirname, "..");

export async function until<T>(what: string, look: () => T | undefined | false | Promise<T | undefined | false>, ms = 40_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const seen = await look();
    if (seen) return seen;
  }
  throw new Error(`${what}: not in ${ms / 1000} s`);
}

export interface Check {
  name: string;
  ok: boolean;
  saw: string;
}

/** Prints what holds and what does not. The number of the second kind is what the program ends with. */
export function told(checks: Check[]): number {
  console.log();
  for (const c of checks) console.log(`${c.ok ? "✅" : "❌"} ${c.name}${c.ok ? "" : `\n     ${c.saw.slice(0, 600)}`}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`\n${checks.length - failed} of ${checks.length} checks hold`);
  return failed;
}

export class Machine {
  private readonly env: NodeJS.ProcessEnv;
  private readonly kept = new Set<ChildProcess>();

  constructor(
    readonly name: string,
    readonly dir: string,
    /** the folders of its own workers */
    workers: string[],
    private readonly show: (line: string) => void,
  ) {
    mkdirSync(join(dir, "out", "config"), { recursive: true });
    // as an install leaves a machine: every worker is off until somebody switches it on
    writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ enabled: false, sandbox: { mode: canJail() ? "bwrap" : "off" } }));
    for (const w of workers) cpSync(w, join(dir, "genome", basename(w)), { recursive: true });
    // a key or a setting of whoever runs this must not get in: each machine has its own
    this.env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(STEM_CELL_|NODE_TEST_CONTEXT)/.test(k))), STEM_CELL_INSTANCE: dir };
  }

  /** in a session of its own, so nobody at the terminal is asked anything */
  private start(args: string[]): ChildProcess & { stdout: NonNullable<ChildProcess["stdout"]> } {
    this.show(`${this.name} $ stem-cell ${args.map((a) => (/^[\w:/.,=-]+$/.test(a) ? a : `'${a}'`)).join(" ")}`);
    return spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, env: this.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  }

  async says(...args: string[]): Promise<string> {
    const r = await collect(this.start(args), { timeoutMs: 60_000, label: args.join(" ") });
    if (r.code !== 0) throw new Error(`${this.name}: stem-cell ${args.join(" ")}\n${r.stdout}${r.stderr}`);
    return r.stdout;
  }

  /** Runs until `stop`. Resolves with the first thing it says that `ready` finds. */
  keeps(ready: RegExp, ...args: string[]): Promise<{ said: string; stop: () => Promise<void> }> {
    const child = this.start(args);
    this.kept.add(child);
    const gone = new Promise<void>((done) => child.once("exit", () => done()));
    const stop = (): Promise<void> => (this.kept.delete(child), child.kill("SIGTERM"), gone);
    let said = "";
    return new Promise((done, failed) => {
      const hear = (d: unknown): void => {
        said += String(d);
        const found = ready.exec(said);
        if (found) done({ said: found[1] ?? found[0], stop });
      };
      child.stdout.on("data", hear);
      child.stderr!.on("data", hear);
      child.once("exit", () => failed(new Error(`${this.name}: stem-cell ${args.join(" ")} has ended\n${said}`)));
    });
  }

  async stop(): Promise<void> {
    await Promise.all([...this.kept].map((c) => new Promise<void>((done) => (c.exitCode !== null || c.signalCode !== null ? done() : (c.once("exit", () => done()), void c.kill("SIGTERM"))))));
  }

  read<T>(file: string): T | undefined {
    try {
      return JSON.parse(readFileSync(join(this.dir, file), "utf8")) as T;
    } catch {
      return undefined;
    }
  }
}
