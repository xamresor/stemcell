// One run of one message, as far as it has got: what may be used again, and what must not be done again.
//
// Two different promises live on the same store (medium/src/progress.ts):
//
//   · A step's RESULT is used again when a run was cut (the process died, or the work waited for money or for the
//     model) and nothing it was made from has changed. The model's answer is the expensive one. A run that FAILED
//     starts from its first step, as it always did: the kept answer may be the very thing that broke it.
//   · An ACTION outside (`once` in the manifest) is not repeated, whatever changed. It is marked before it starts. A
//     mark without a result means the process died in the middle, and then nobody but a person can tell.
//
// "Nothing has changed" is one hash of the worker, its settings, the message and every output so far. So a step is
// used again only where the run stands exactly as it stood the first time.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import type { ClockPort, ProgressPort } from "@stem-cell/medium";
import type { Deed } from "./receipt.js";
import type { Spend } from "./spend.js";
import type { TrustLabel } from "./trust.js";

/** A page fetched yesterday is yesterday's page. Past this the run starts again. */
const FRESH_MS = 24 * 60 * 60 * 1000;

export interface KeptResult {
  output: unknown;
  evidence: string[];
  trust?: TrustLabel;
  spend?: Spend;
  /** what it did outside, in case the process died before the receipt was written */
  did?: Deed | Deed[];
}

interface Entry {
  /** the run that wrote it; a run that goes on keeps its name */
  run: string;
  /** where the run stood before this step */
  after: string;
  /** absent = an outside action that has begun, and nothing more is known */
  result?: KeptResult;
}

type Loaded = Entry & { at: number };

/** What a run has so far. A step may change both, so they are read again each time. */
interface Standing {
  input: unknown;
  state: Record<string, unknown>;
}

const sha = (...parts: (string | Buffer)[]): string => {
  const h = createHash("sha256");
  for (const p of parts) h.update(`${p.length}:`).update(p);
  return h.digest("hex");
};

/** Would JSON give back exactly this? A Map, a Date or a class instance would come back as something else. */
export function isPlain(v: unknown): boolean {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(isPlain);
  if (typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return false;
  return Object.values(v).every((x) => x === undefined || isPlain(x));
}

const NOT_THE_WORKER = new Set(["test", "node_modules", "__pycache__"]);

/** Everything a worker is made of, as one hash. Names are relative: the same worker in the next release is the same. */
export function folderDigest(cellRoot: string): string {
  const parts: (string | Buffer)[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, e.name);
      if (NOT_THE_WORKER.has(e.name) || (e.isDirectory() && e.name.startsWith("."))) continue;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) parts.push(relative(cellRoot, path), readFileSync(path));
      else if (e.isSymbolicLink()) parts.push(relative(cellRoot, path), readlinkSync(path));
    }
  };
  walk(cellRoot);
  return sha(...parts);
}

export class Progress {
  /** the name of the run this one goes on with, or its own */
  readonly runId: string;
  private readonly entries = new Map<string, Loaded>();
  private readonly seed: string;
  /** where the run stands before the step being asked about; undefined = it holds something JSON cannot, so nobody can say */
  private here: string | undefined;

  /** `madeFrom` is what a run starts from besides the message itself: the worker, its settings, the message's type. */
  constructor(
    private readonly port: ProgressPort,
    private readonly cell: string,
    private readonly key: string,
    private readonly clock: ClockPort,
    runId: string,
    madeFrom: string[],
    input: unknown,
  ) {
    this.seed = sha("format 1", ...madeFrom);
    for (const e of port.read(cell, key)) this.entries.set(e.step, { ...(JSON.parse(e.body) as Entry), at: e.at });
    this.here = this.stand({ input, state: {} });
    this.runId = [...this.entries.values()].find((e) => this.follows(e))?.run ?? runId;
  }

  private stand(s: Standing): string | undefined {
    return isPlain(s.input) && isPlain(s.state) ? sha(this.seed, JSON.stringify([s.input, s.state])) : undefined;
  }

  /** Was it made where this run stands now, not long ago, and are its files still there? */
  private follows(e: Loaded | undefined): e is Loaded & { result: KeptResult } {
    return e?.result !== undefined && e.after === this.here && this.clock.now() - e.at < FRESH_MS && e.result.evidence.every((f) => existsSync(f));
  }

  /** Ask before every step. What this step gave the last time, if it would be asked the same question now. */
  reuse(step: string, now: Standing): KeptResult | undefined {
    this.here = this.stand(now);
    const e = this.entries.get(step);
    return this.follows(e) ? e.result : undefined;
  }

  /**
   * An outside action is about to start. `go`: nobody has. A result: it was done. `unknown`: it was begun and nobody
   * knows how it ended. `lost`: somebody began it after this run had started, so the message is theirs now.
   */
  begin(step: string): "go" | "lost" | "unknown" | KeptResult {
    const e = this.entries.get(step);
    if (e) return e.result ?? "unknown";
    return this.port.add(this.cell, this.key, step, JSON.stringify(this.entry())) ? "go" : "lost";
  }

  /** The action itself says that it did not happen. */
  didNotHappen(step: string): void {
    this.port.remove(this.cell, this.key, [step]);
  }

  /** The action is done. Kept at once and as it is, also when JSON loses a part of the answer: that it happened is the point. */
  done(step: string, result: KeptResult): void {
    this.write(step, this.entry(result));
  }

  /**
   * The step is done. Not kept when somebody could not go on from it: its answer is more than JSON holds, or it changed
   * an earlier output on the way, which only running it again would repeat.
   */
  keep(step: string, result: KeptResult, now: Standing): void {
    if (this.here !== undefined && isPlain(result.output ?? null) && this.stand(now) === this.here) this.write(step, this.entry(result));
  }

  /** The run failed: the next try starts from the first step, under its own name, and only what was done outside stays done. */
  failed(actions: string[]): void {
    const kept = this.port.read(this.cell, this.key);
    this.port.remove(this.cell, this.key, kept.map((e) => e.step).filter((s) => !actions.includes(s)));
    for (const e of kept) if (actions.includes(e.step)) this.write(e.step, { ...(JSON.parse(e.body) as Entry), after: "" });
  }

  /** The message is settled. */
  forget(): void {
    this.port.remove(this.cell, this.key);
  }

  private entry(result?: KeptResult): Entry {
    return { run: this.runId, after: this.here ?? "", ...(result ? { result } : {}) };
  }

  private write(step: string, entry: Entry): void {
    this.port.write(this.cell, this.key, step, JSON.stringify(entry));
  }
}
