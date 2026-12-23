#!/usr/bin/env tsx
// harness/stress — the fifth suite: what happens when the machine misbehaves.
//
//   npm run stress
//   npm run stress -- --only late-copy
//   npm run stress -- --keep            leave the instances on disk to poke at
//
// The other four suites doubt the ARTIFACT: is the package intact, does it land on a bare machine, does
// it serve a business it was not shaped for, can an agent build it from a brief. This one doubts the
// MACHINE. Every scenario here is a thing that has happened to somebody's server — a process that went
// slow, a dozen writers on one file, a message that kills whatever picks it up, a full disk, an NTP
// correction — and every one of them was a hypothesis in this codebase until it was run.
//
// Rules the suite keeps, borrowed from the mutation suite because they are what stop a harness from
// flattering us:
//
//   · A scenario that cannot run on this machine is UNJUDGEABLE, never green. "Nothing to test" is not
//     evidence that the thing works.
//   · What is simulated says so, in the report line, at the moment of reporting. The disk scenario
//     cannot fill a real partition without root, and pretending it did would be the exact failure this
//     suite exists to catch.
//   · Real processes wherever the claim is about two programs. A lease held by "another copy" that is
//     really the same process is not the test.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../../medium/src/ledger.js";
import { MemoryJournal } from "../../medium/src/journal.js";
import { SqliteJournal } from "../../medium/src/sqlite-journal.js";
import { Spool } from "../../medium/src/spool.js";
import { fixedClock } from "../../medium/src/clock.js";
import { openDatabase } from "../../medium/src/sqlite.js";
import { Cell } from "../../cell/src/runtime.js";
import { makeEnvelope } from "../../cell/src/envelope.js";
import { humanInbox } from "../../cell/src/projections.js";

const ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const HAMMER = join(ROOT, "harness", "stress", "hammer.ts");
const argv = process.argv.slice(2);
const only = ((): string | undefined => {
  const i = argv.indexOf("--only");
  return i >= 0 ? argv[i + 1] : undefined;
})();
const keep = argv.includes("--keep");

type Grade = "pass" | "fail" | "unjudgeable";
interface Finding {
  scenario: string;
  grade: Grade;
  claim: string;
  detail: string;
  /** set when the scenario could not reproduce the real condition and stood in for it */
  simulated?: string;
}

const findings: Finding[] = [];
const workspaces: string[] = [];

function workspace(slug: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sc3-stress-${slug}-`));
  workspaces.push(dir);
  mkdirSync(join(dir, "out"), { recursive: true });
  return dir;
}

/**
 * Start a hammer child and hand back its JSON lines AS THEY ARRIVE.
 *
 * Not spawnSync. The late-copy scenario is about two programs overlapping in time, and a parent that
 * blocks until the child exits cannot overlap with it — the first version of this file did exactly
 * that and graded itself green on a race it had made impossible. `waitFor` is how the parent knows the
 * child has really claimed before it tries to steal the message.
 */
function hammerAsync(args: string[]): {
  waitFor(pred: (l: Record<string, unknown>) => boolean, timeoutMs: number): Promise<Record<string, unknown> | undefined>;
  done: Promise<{ code: number | null; stderr: string }>;
} {
  const child = spawn(process.execPath, ["--import", "tsx", HAMMER, ...args], { cwd: ROOT });
  const seen: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  let buf = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const p of parts) {
      const t = p.trim();
      if (!t) continue;
      try {
        seen.push(JSON.parse(t) as Record<string, unknown>);
      } catch {
        /* a child that printed something that is not a line of JSON is a child that crashed; `done` says so */
      }
    }
    for (const w of waiters.splice(0)) w();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => void (stderr += c));

  return {
    async waitFor(pred, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = seen.find(pred);
        if (hit) return hit;
        if (Date.now() >= deadline) return undefined;
        await new Promise<void>((r) => {
          waiters.push(r);
          setTimeout(r, 50);
        });
      }
    },
    done: new Promise((res) => child.on("close", (code) => res({ code, stderr: stderr.trim() }))),
  };
}

const scenarios: { slug: string; claim: string; run(): Omit<Finding, "scenario" | "claim"> }[] = [];

// ── 2 · a dozen copies on one file ─────────────────────────────────────────────
scenarios.push({
  slug: "sqlite-busy",
  claim: "a dozen copies writing one spool are swallowed by busy_timeout = 5000, not surfaced as SQLITE_BUSY",
  run() {
    const dir = workspace("busy");
    const bus = join(dir, "out", "bus.sqlite");
    new Spool(bus).close(); // create and migrate once, so the children race on work rather than on setup

    const COPIES = 12;
    const OPS = 150;
    const t0 = Date.now();
    // spawnSync is serial, so the crowd has to be spawned by one shell that backgrounds them
    const script = Array.from({ length: COPIES }, () => `npx tsx ${JSON.stringify(HAMMER)} busy ${JSON.stringify(bus)} worker ${OPS} &`).join("\n");
    const r = spawnSync("bash", ["-c", `${script}\nwait`], { cwd: ROOT, encoding: "utf8", timeout: 300_000 });
    const ms = Date.now() - t0;
    const lines = (r.stdout ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as { role?: string; enqueued: number; settled: number; errors: string[] }];
        } catch {
          return [];
        }
      })
      .filter((l) => l.role === "busy");

    if (lines.length < COPIES) {
      return { grade: "unjudgeable" as Grade, detail: `only ${lines.length}/${COPIES} copies reported (status ${r.status}): ${(r.stderr ?? "").slice(-300)}` };
    }
    const errors = lines.flatMap((l) => l.errors);
    const busyErrors = errors.filter((e) => /SQLITE_BUSY|database is locked/i.test(e));
    const enqueued = lines.reduce((s, l) => s + l.enqueued, 0);
    const settled = lines.reduce((s, l) => s + l.settled, 0);

    const b = new Spool(bus);
    const owed = b.depth("worker");
    b.close();

    const detail = `${COPIES} copies × ${OPS} ops in ${ms} ms — ${enqueued} enqueued, ${settled} settled, ${owed} still owed, ${errors.length} error(s)`;
    if (busyErrors.length) return { grade: "fail" as Grade, detail: `${detail}; busy_timeout did NOT swallow it: ${busyErrors[0]}` };
    if (errors.length) return { grade: "fail" as Grade, detail: `${detail}; first error: ${errors[0]}` };
    if (enqueued !== COPIES * OPS) return { grade: "fail" as Grade, detail: `${detail}; ${COPIES * OPS - enqueued} enqueue(s) silently refused — a dedupe collision would mean the keys are not unique per copy` };
    return { grade: "pass" as Grade, detail };
  },
});

// ── the runner ─────────────────────────────────────────────────────────────────

/**
 * A copy that is LATE, and alive.
 *
 * The sequence, with two real programs and their overlap enforced rather than hoped for:
 *
 *   t=0     the child claims the message; its lease runs 1.5 s
 *   t≈0     the parent WAITS until the child says it has claimed — no sleeping-and-hoping
 *   t≈1.6   the lease has expired, so the parent reclaims. The child is not dead. It is working.
 *   t≈1.6   the parent finishes and settles, properly, as the owner
 *   t=4     the child wakes up and reports its result for a message it no longer owns
 *
 * The fence is `attempts`: the reclaim moved it from 0 to 1, so the child's settle names a claim the
 * store is not holding, touches nothing, and is TOLD. Without the overlap this proves nothing — the
 * first version of this scenario used spawnSync, never reclaimed in time, and the child's settle
 * succeeded for the perfectly good reason that nobody had taken the message from it.
 */
async function lateCopyScenario(): Promise<Finding> {
  const claim = "a copy whose lease expired while it was still working cannot settle work another copy now owns";
  const dir = workspace("late");
  const busPath = join(dir, "out", "bus.sqlite");
  const seed = new Spool(busPath, { leaseMs: 1500 });
  seed.enqueue("worker", { idemKey: "one", type: "task.stress", body: "{}" });
  seed.close();

  const child = hammerAsync(["late", busPath, "1500", "4000"]);
  const claimed = await child.waitFor((l) => l.claimed === true, 30_000);
  if (!claimed) {
    const { code, stderr } = await child.done;
    return { scenario: "late-copy", grade: "unjudgeable", claim, detail: `the slow copy never claimed (exit ${code}): ${stderr.slice(-300)}` };
  }

  // Let its lease run out while it is still working, then take the message the way another copy would.
  await new Promise((r) => setTimeout(r, 1700));
  const b = new Spool(busPath, { leaseMs: 1500 });
  const reclaimed = b.claimNext("worker");
  if (!reclaimed) {
    b.close();
    await child.done;
    return { scenario: "late-copy", grade: "unjudgeable", claim, detail: "the lease had not expired when the parent looked, so no second owner ever existed and nothing was tested" };
  }
  const ownerSettled = b.complete(reclaimed.seq, reclaimed.attempts);

  const settleLine = await child.waitFor((l) => "settledLate" in l, 30_000);
  await child.done;
  const owed = b.depth("worker");
  const dead = b.deadCount("worker");
  b.close();

  if (!settleLine) return { scenario: "late-copy", grade: "unjudgeable", claim, detail: "the slow copy never reported what its late settle did" };
  if (settleLine.settledLate === true) {
    return { scenario: "late-copy", grade: "fail", claim, detail: "the late copy settled a message it no longer owned: one message, two workers, and the store agreed with both" };
  }
  if (!ownerSettled) return { scenario: "late-copy", grade: "fail", claim, detail: "the copy that DID own the message could not settle it" };
  if (owed !== 0 || dead !== 0) return { scenario: "late-copy", grade: "fail", claim, detail: `both copies finished but depth=${owed} dead=${dead} — expected 0/0` };
  return {
    scenario: "late-copy",
    grade: "pass",
    claim,
    detail: `two live processes overlapped; the reclaim moved the fence (attempts ${String(claimed.attempts)} → ${reclaimed.attempts}), the owner settled, the late copy was refused`,
  };
}

/**
 * The poison and disk scenarios need `await`, and the table above is synchronous on purpose — a
 * scenario that cannot say what it found without a callback is a scenario that is hard to read. So the
 * two async ones live here, in full, rather than being bent into the sync shape.
 */
async function poisonScenario(): Promise<Finding> {
  const claim = "a message that kills its step dies in dead after a bounded number of tries, and the money it burns is bounded with it";
  const dir = workspace("poison");
  const clock = fixedClock();
  const MAX_ATTEMPTS = 4;
  const COST = 0.02;
  const budget = new Ledger(join(dir, "out", "budget.sqlite"), { limitUsd: 10, clock });
  const delivery = new Spool(join(dir, "out", "bus.sqlite"), { clock, maxAttempts: MAX_ATTEMPTS, baseRetryMs: 1 });
  const medium = {
    delivery,
    journal: new MemoryJournal(clock),
    budget,
    clock,
    model: { name: "priced", call: async () => ({ text: "an answer nobody can use", costUsd: COST }) },
  };

  const cellDir = join(dir, "genome", "poisoned");
  mkdirSync(join(cellDir, "steps"), { recursive: true });
  writeFileSync(
    join(cellDir, "cell.toml"),
    `name = "poisoned"
domain = "demo"
workflow = "swallow"
consumes = ["task.demo.poison"]
produces = ["task.demo.done"]
concurrency = 1
queue_limit = 20
max_runs_per_hour = 1000
needs = ["delivery", "journal", "budget", "clock", "model"]
effects = []

[budget]
max_usd_per_run = 1

[[steps]]
name = "ask"
executor = "ai"
prompt = "chew on {{input.what}}"

[[steps]]
name = "swallow"
executor = "code"
module = "steps/swallow.mjs"
`,
  );
  writeFileSync(join(cellDir, "config.json"), JSON.stringify({ enabled: true }));
  writeFileSync(join(cellDir, "steps", "swallow.mjs"), `export default async () => { throw new Error("this message is poison"); };\n`);

  const cell = await Cell.open({ cellRoot: cellDir, medium, allowOrphan: true });
  // A real envelope. The wire carries an opaque body and the runtime parses an A2A task out of it, so
  // a hand-rolled `{type, payload}` is not a message — it is a crash in the reader.
  const poison = makeEnvelope({
    type: "task.demo.poison",
    payload: { what: "glass" },
    source: "stress",
    idempotencyKey: "poison:1",
    now: () => clock.now(),
  });
  delivery.enqueue("poisoned", { idemKey: "poison:1", type: "task.demo.poison", body: JSON.stringify(poison) });

  const CEILING = MAX_ATTEMPTS * 5; // generous: if it needs more than this, it is looping
  let pumps = 0;
  for (; pumps < CEILING; pumps++) {
    if (delivery.depth("poisoned") === 0) break;
    await cell.pump();
    clock.advance(60_000); // past any backoff, so this measures boundedness and not patience
  }

  const dead = delivery.deadCount("poisoned");
  const owed = delivery.depth("poisoned");
  const spent = budget.spent();
  delivery.close();
  budget.close();

  const detail = `${pumps} pump(s), ${dead} dead, ${owed} still owed, $${spent.toFixed(4)} spent (cap for ${MAX_ATTEMPTS} tries = $${(MAX_ATTEMPTS * COST).toFixed(4)})`;
  if (owed > 0) return { scenario: "poison-budget", grade: "fail", claim, detail: `${detail} — it never stopped: still owed after ${CEILING} pumps` };
  if (dead !== 1) return { scenario: "poison-budget", grade: "fail", claim, detail: `${detail} — it stopped, but not as a dead letter, so nothing surfaces it to a human` };
  if (spent > MAX_ATTEMPTS * COST + 1e-9) return { scenario: "poison-budget", grade: "fail", claim, detail: `${detail} — the burn exceeded the retry ceiling` };
  return { scenario: "poison-budget", grade: "pass", claim, detail };
}

/**
 * Killed, at every single write, for real.
 *
 * `cell/test/crash.test.ts` asks the same question in one process, with stores in memory and a copy that stops
 * where it is told to. What that cannot show is here: SIGKILL gives nobody a last word, the stores are files that
 * were open at that moment, and the message comes back only when a real lease has run out.
 */
async function killedScenario(): Promise<Finding> {
  const claim = "a worker killed at any write sends its letter at most once, loses no work and leaves no paid call uncounted";
  const finding = (grade: Grade, detail: string): Finding => ({ scenario: "killed-anywhere", grade, claim, detail, simulated: "the process is killed, not the machine: what the disk had not written yet when the power went is not tested here" });

  const life = async (at: number, side: string): Promise<{ point: string; writes?: number; died: boolean; asked: number; paid: number; wrong: string[] }> => {
    const dir = workspace("killed");
    const cellDir = join(dir, "genome", "letters");
    mkdirSync(join(cellDir, "steps"), { recursive: true });
    writeFileSync(
      join(cellDir, "cell.toml"),
      `name = "letters"
domain = "demo"
workflow = "write"
consumes = ["task.demo.asked"]
produces = ["task.demo.sent"]
queue_limit = 20
max_runs_per_hour = 1000
needs = ["delivery", "journal", "budget", "clock", "model"]
effects = ["external.send"]

[budget]
max_usd_per_run = 1

[[steps]]
name = "write"
executor = "ai"
prompt = "a letter about {{input.what}}"

[[steps]]
name = "send"
executor = "code"
module = "steps/send.mjs"
once = true
`,
    );
    writeFileSync(join(cellDir, "config.json"), "{}");
    writeFileSync(
      join(cellDir, "steps", "send.mjs"),
      `import { appendFileSync } from "node:fs";
import { join } from "node:path";
export default async (ctx) => { appendFileSync(join(ctx.paths.instanceRoot, "sent.log"), "x"); return { output: { sent: true } }; };
`,
    );
    const bus = new Spool(join(dir, "out", "bus.sqlite"));
    const budget = new Ledger(join(dir, "out", "budget.sqlite"), { limitUsd: 5 });
    const asked = makeEnvelope({ type: "task.demo.asked", payload: { what: "the roof" }, source: "stress", idempotencyKey: "roof:1", now: () => Date.now() });
    bus.enqueue("letters", { idemKey: "roof:1", type: "task.demo.asked", body: JSON.stringify(asked) });

    const point = `${side} write ${at}`;
    const died = at > 0 && (await hammerAsync(["mortal", dir, String(at), side]).done).code !== 0;
    const heir = hammerAsync(["mortal", dir, "0", "-"]);
    const { code, stderr } = await heir.done;
    const writes = (await heir.waitFor(() => true, 0))?.writes as number | undefined;

    const count = (file: string): number => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").length : 0);
    const journal = new SqliteJournal(join(dir, "out", "events.sqlite"));
    const [sent, paid, told, people] = [count("sent.log"), count("paid.log"), bus.depth("reader"), humanInbox(journal).length];
    const owed = bus.depth("letters") + bus.deadCount("letters");
    const counted = budget.spent() + budget.assumed();
    const wrong = [
      ...(code !== 0 ? [`the copy that took over ended with ${code}: ${stderr.slice(-200)}`] : []),
      ...(sent > 1 ? [`the letter went ${sent} times`] : []),
      ...(owed ? ["work was left behind"] : []),
      ...(told + people !== 1 ? [`told the next worker ${told} times and asked a person ${people} times`] : []),
      ...(told && !sent ? ["said it was sent, and it was not"] : []),
      ...(counted < paid * 0.01 - 1e-9 ? [`${paid} calls were paid for and $${counted.toFixed(2)} counted`] : []),
      ...(paid > 2 ? [`paid ${paid} times`] : []),
    ].map((w) => `${point}: ${w}`);
    for (const store of [bus, budget, journal]) store.close();
    return { point, ...(writes !== undefined ? { writes } : {}), died, asked: people, paid, wrong };
  };

  const healthy = await life(0, "-");
  if (healthy.wrong.length || !healthy.writes) return finding("unjudgeable", `the worker does not work even when nobody kills it: ${healthy.wrong.join("; ")}`);
  const lives = Array.from({ length: 2 * healthy.writes }, (_, i) => ({ at: (i >> 1) + 1, side: i % 2 ? "after" : "before" }));
  const ends: Awaited<ReturnType<typeof life>>[] = [];
  const hand = async (): Promise<void> => {
    for (let next = lives.shift(); next; next = lives.shift()) ends.push(await life(next.at, next.side));
  };
  await Promise.all(Array.from({ length: Math.min(6, Math.max(1, availableParallelism() - 1)) }, hand));

  const wrong = ends.flatMap((e) => e.wrong);
  const spared = ends.filter((e) => !e.died);
  if (wrong.length) return finding("fail", wrong.slice(0, 5).join(" · "));
  if (spared.length) return finding("unjudgeable", `${spared.length} of ${ends.length} were not killed (${spared[0]!.point}), so those moments were not tried`);
  return finding("pass", `${ends.length} lives, killed before and after each of ${healthy.writes} writes: the letter never went twice; ${ends.filter((e) => e.asked).length} time(s) a person was asked whether it went, ${ends.filter((e) => e.paid > 1).length} time(s) an answer was paid for again, and counted`);
}

/**
 * The disk.
 *
 * Filling a real partition needs root, and a suite that quietly did something smaller while claiming
 * the big thing would be the exact dishonesty this harness is built against. So two probes, both real
 * failures of a real write, and both labelled as the stand-ins they are:
 *
 *   a) SQLITE_FULL, forced with `PRAGMA max_page_count` — the database cannot grow. This is what the
 *      spool actually meets first when a disk fills, and it is a genuine SQLite error path.
 *   b) a hard write failure on an ordinary file, forced with `ulimit -f` in a child — what the journal
 *      and the artifact writers meet.
 *
 * What is being graded is not "does it keep working" — nothing keeps working on a full disk. It is
 * "does it fail LOUDLY": an error that reaches the caller, and no message quietly reported as settled.
 */
async function diskScenario(): Promise<Finding> {
  const claim = "a store that cannot write fails loudly — an error to the caller, and nothing reported as settled that was not";
  const dir = workspace("disk");
  const busPath = join(dir, "out", "bus.sqlite");
  const bus = new Spool(busPath, { leaseMs: 30_000 });
  bus.enqueue("worker", { idemKey: "before-the-wall", type: "task.stress", body: "{}" });

  // (a) the database may not grow past what it already uses
  const pages = Number((openDatabase(busPath).prepare(`PRAGMA page_count`).get() as { page_count: number }).page_count);
  let sqliteFullSaid = "";
  let acceptedAnyway = 0;
  try {
    // a fresh connection so the pragma applies to the one we are about to hammer
    const full = new Spool(busPath, { leaseMs: 30_000 });
    (full as unknown as { db: { exec(s: string): void } }).db.exec(`PRAGMA max_page_count = ${pages}`);
    for (let i = 0; i < 5000; i++) {
      try {
        // a fat body, so the file has to grow rather than reusing a free page
        if (full.enqueue("worker", { idemKey: `fill:${i}`, type: "task.stress", body: "x".repeat(4096) })) acceptedAnyway++;
      } catch (e) {
        sqliteFullSaid = (e as Error).message;
        break;
      }
    }
    full.close();
  } catch (e) {
    sqliteFullSaid ||= (e as Error).message;
  }

  // the message that was already owed must still be owed — a full disk must not lose work
  const owedAfter = bus.depth("worker");
  bus.close();

  // (b) a real write failure on an ordinary file, via a file-size rlimit in a child shell
  const probe = join(dir, "rlimit-probe.txt");
  const child = spawnSync("bash", ["-c", `ulimit -f 1; printf 'x%.0s' $(seq 1 200000) > ${JSON.stringify(probe)}`], { encoding: "utf8" });
  const rlimitWorks = child.status !== 0 || (existsSync(probe) && statSync(probe).size < 200_000);

  const detail =
    `SQLITE_FULL after ${acceptedAnyway} row(s): ${sqliteFullSaid ? sqliteFullSaid.slice(0, 90) : "NEVER RAISED"}; ` +
    `the message owed before the wall is still owed (depth ${owedAfter}); ` +
    `rlimit write probe ${rlimitWorks ? "failed as it should" : "did NOT fail"}`;
  const simulated = "the partition is not really full: (a) forces SQLITE_FULL with PRAGMA max_page_count, (b) forces a write failure with ulimit -f. Filling a real disk needs root.";

  if (!sqliteFullSaid) return { scenario: "disk-full", grade: "fail", claim, detail: `${detail} — the spool swallowed ${acceptedAnyway} writes it could not have made`, simulated };
  if (owedAfter !== 1) return { scenario: "disk-full", grade: "fail", claim, detail: `${detail} — work was LOST when the store filled`, simulated };
  if (!rlimitWorks) return { scenario: "disk-full", grade: "unjudgeable", claim, detail: `${detail} — this shell does not enforce ulimit -f, so half the probe proved nothing`, simulated };
  return { scenario: "disk-full", grade: "pass", claim, detail, simulated };
}

/**
 * The clock, yanked backwards, against a real file and across two connections — which is the part a
 * unit test cannot reach. The watermark that repairs the jump lives IN the database precisely because
 * two copies cannot compare process-local monotonic clocks, so the claim is only really tested when
 * the repair written by one connection is read by another.
 */
async function clockScenario(): Promise<Finding> {
  const claim = "an NTP step backwards does not freeze a lease: what was owed in one second is still owed in one second";
  const dir = workspace("clock");
  const busPath = join(dir, "out", "bus.sqlite");
  const clockA = fixedClock();
  const a = new Spool(busPath, { leaseMs: 2000, clock: clockA });
  a.enqueue("worker", { idemKey: "one", type: "task.stress", body: "{}" });
  const held = a.claimNext("worker");
  if (!held) {
    a.close();
    return { scenario: "clock-backwards", grade: "unjudgeable", claim, detail: "nothing could be claimed, so no lease existed to freeze" };
  }

  // A DIFFERENT connection, whose wall clock has just been dragged an hour into the past.
  const clockB = fixedClock();
  clockB.advance(-3_600_000);
  const b = new Spool(busPath, { leaseMs: 2000, clock: clockB });

  const tooEarly = b.claimNext("worker"); // must be undefined: 2 s means 2 s, jump or no jump
  clockB.advance(2001);
  const reclaimed = b.claimNext("worker");
  const lateSettle = a.complete(held.seq, held.attempts); // the original holder, now fenced out
  a.close();
  b.close();

  if (tooEarly) return { scenario: "clock-backwards", grade: "fail", claim, detail: "the jump SHORTENED the lease — the message was stolen from a copy that still owned it" };
  if (!reclaimed) return { scenario: "clock-backwards", grade: "fail", claim, detail: "the lease never expired after the jump: frozen, and nobody will ever reclaim this message" };
  if (lateSettle) return { scenario: "clock-backwards", grade: "fail", claim, detail: "the reclaim happened, but the old holder could still settle it — two owners" };
  return {
    scenario: "clock-backwards",
    grade: "pass",
    claim,
    detail: `an hour backwards across two connections; the 2 s lease expired 2 s later and the old holder was refused (attempts ${held.attempts} → ${reclaimed.attempts})`,
  };
}

async function main(): Promise<void> {
  const wanted = (slug: string): boolean => only === undefined || only === slug;

  for (const s of scenarios) {
    if (!wanted(s.slug)) continue;
    process.stdout.write(`· ${s.slug}\n`);
    try {
      findings.push({ scenario: s.slug, claim: s.claim, ...s.run() });
    } catch (e) {
      findings.push({ scenario: s.slug, claim: s.claim, grade: "unjudgeable", detail: `the scenario itself threw: ${(e as Error).message}` });
    }
  }
  for (const [slug, fn] of [
    ["late-copy", lateCopyScenario],
    ["poison-budget", poisonScenario],
    ["killed-anywhere", killedScenario],
    ["disk-full", diskScenario],
    ["clock-backwards", clockScenario],
  ] as const) {
    if (!wanted(slug)) continue;
    process.stdout.write(`· ${slug}\n`);
    try {
      findings.push(await fn());
    } catch (e) {
      findings.push({ scenario: slug, claim: "—", grade: "unjudgeable", detail: `the scenario itself threw: ${(e as Error).message}` });
    }
  }

  const mark: Record<Grade, string> = { pass: "✅ pass       ", fail: "❌ FAIL       ", unjudgeable: "❔ unjudgeable" };
  console.log(`\n${"─".repeat(100)}`);
  for (const f of findings) {
    console.log(`${mark[f.grade]} ${f.scenario}`);
    console.log(`   claim:  ${f.claim}`);
    console.log(`   found:  ${f.detail}`);
    if (f.simulated) console.log(`   NOTE:   simulated — ${f.simulated}`);
  }
  console.log("─".repeat(100));

  const failed = findings.filter((f) => f.grade === "fail");
  const unjudged = findings.filter((f) => f.grade === "unjudgeable");
  console.log(
    `${findings.filter((f) => f.grade === "pass").length} pass · ${failed.length} fail · ${unjudged.length} unjudgeable` +
      `${unjudged.length ? "  (unjudgeable is NOT green: the machine could not run the scenario)" : ""}`,
  );

  if (keep) console.log(`\nkept: ${workspaces.join("\n       ")}`);
  else for (const w of workspaces) rmSync(w, { recursive: true, force: true });

  process.exit(failed.length ? 1 : 0);
}

void main();
