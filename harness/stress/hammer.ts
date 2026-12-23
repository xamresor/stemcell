#!/usr/bin/env tsx
// A child process for the stress suite. It exists because the interesting failures need REAL processes:
// a lease can only be "held by somebody else" if somebody else is a separate program, and SQLITE_BUSY
// is a thing one connection does to another.
//
// Three roles, driven from argv, printing JSON lines on stdout and nothing else — the parent parses those
// and nothing about the child's timing has to be guessed.
//
//   hammer.ts late   <bus.sqlite> <leaseMs> <workMs>   claim, work past the lease, then try to settle
//   hammer.ts busy   <bus.sqlite> <cell> <ops>         enqueue/claim/complete in a tight loop
//   hammer.ts mortal <instance> <n> <before|after>     run the instance's worker; killed at its n-th write (0 = lives)
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger, Spool, SqliteJournal, SqliteProgress, realClock } from "../../medium/src/index.js";
import { StaticRegistry } from "../../cell/src/registry.js";
import { Cell } from "../../cell/src/runtime.js";

const [role, rawPath, a, b] = process.argv.slice(2);
// argv is `string | undefined` and this file is a child process: a missing argument here means the
// PARENT called it wrong, and failing on the first line with the reason beats a confusing crash three
// calls deeper. Found when the tools finally got a typecheck of their own (2026-08-19).
if (!role || !rawPath) {
  process.stderr.write("hammer.ts <late|busy|mortal> <path> <a> <b> — a required argument is missing\n");
  process.exit(2);
}
const path: string = rawPath;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const say = (o: unknown): void => void process.stdout.write(`${JSON.stringify(o)}\n`);

if (role === "late") {
  // Copy A: claims, then goes slow enough that its lease expires while it is still alive and working.
  const leaseMs = Number(a);
  const workMs = Number(b);
  const bus = new Spool(path, { leaseMs });
  const claim = bus.claimNext("worker");
  if (!claim) {
    say({ role: "late", claimed: false });
    bus.close();
    process.exit(0);
  }
  say({ role: "late", claimed: true, seq: claim.seq, attempts: claim.attempts });
  await sleep(workMs);
  // The whole point: this copy is not crashed, not hung, not disconnected. It is simply late, and it
  // is about to report a result for work that now belongs to somebody else.
  const settled = bus.complete(claim.seq, claim.attempts);
  say({ role: "late", settledLate: settled });
  bus.close();
} else if (role === "busy") {
  // One of a crowd, all writing to one SQLite file through their own connection.
  const cell = String(a);
  const ops = Number(b);
  const bus = new Spool(path, { leaseMs: 30_000 });
  let enqueued = 0;
  let claimed = 0;
  let settled = 0;
  const errors: string[] = [];
  for (let i = 0; i < ops; i++) {
    try {
      if (bus.enqueue(cell, { idemKey: `${process.pid}:${i}`, type: "task.stress", body: "{}" })) enqueued++;
      const c = bus.claimNext(cell);
      if (c) {
        claimed++;
        if (bus.complete(c.seq, c.attempts)) settled++;
      }
    } catch (e) {
      // SQLITE_BUSY is the one we are hunting; anything else is recorded verbatim rather than lumped in
      errors.push((e as Error).message);
    }
  }
  bus.close();
  say({ role: "busy", pid: process.pid, enqueued, claimed, settled, errors });
} else if (role === "mortal") {
  // SIGKILL and not process.exit: nothing gets a last word, no `finally`, no handler, no database closed.
  const at = Number(a);
  let writes = 0;
  const port = <T extends object>(p: T, methods: string[]): T =>
    new Proxy(p, {
      get(target, key) {
        const f: unknown = Reflect.get(target, key);
        if (typeof f !== "function") return f;
        return (...args: unknown[]) => {
          const last = methods.includes(String(key)) && ++writes === at;
          if (last && b === "before") process.kill(process.pid, "SIGKILL");
          const r: unknown = f.apply(target, args);
          if (last) process.kill(process.pid, "SIGKILL");
          return r;
        };
      },
    });
  const out = join(path, "out");
  const delivery = new Spool(join(out, "bus.sqlite"), { leaseMs: 1000 });
  const journal = new SqliteJournal(join(out, "events.sqlite"));
  const budget = new Ledger(join(out, "budget.sqlite"));
  const progress = new SqliteProgress(join(out, "progress.sqlite"));
  const entry = (name: string, consumes: string[], produces: string[]) => ({ name, domain: "demo", workflow: "write", consumes, produces, cell_contract_version: 1 });
  const cell = await Cell.open({
    cellRoot: join(path, "genome", "letters"),
    instanceRoot: path,
    grants: ["external.send"],
    registry: new StaticRegistry([entry("letters", ["task.demo.asked"], ["task.demo.sent"]), entry("reader", ["task.demo.sent"], [])]),
    medium: {
      delivery: port(delivery, ["enqueue", "claimNext", "complete", "fail", "defer", "renew", "recordOutput"]),
      journal: port(journal, ["append", "appendDtc"]),
      budget: port(budget, ["authorize", "capture", "release", "assume"]),
      progress: port(progress, ["write", "add", "remove"]),
      clock: realClock,
      model: { name: "priced", call: async () => (appendFileSync(join(path, "paid.log"), "x"), { text: "Dear Sir", costUsd: 0.01 }) },
    },
  });
  for (const until = Date.now() + 10_000; delivery.depth("letters") > 0 && Date.now() < until; await sleep(50)) await cell.pump();
  say({ role: "mortal", writes });
  for (const store of [delivery, journal, budget, progress]) store.close();
} else {
  say({ error: `unknown role ${JSON.stringify(role)}` });
  process.exit(2);
}
