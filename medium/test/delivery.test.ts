// One suite, run twice: once against the SQLite spool, once against the delivery that has no bus.
//
// This is not thoroughness for its own sake. The rule that call parameters are a fallback rather
// than a second path only holds if "no bus" is indistinguishable from "a bus" to the layer above —
// and the honest way to claim that is to make both pass the same contract, not to assert it in a
// comment. If one of these two ever needs its own special case in a test, the layer has a hole.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryDelivery } from "../src/memory.js";
import { Spool } from "../src/spool.js";
import { fixedClock } from "../src/clock.js";
import type { ClockPort, DeliveryPort } from "../src/ports.js";

const wire = (idemKey: string, type = "task.demo") => ({ idemKey, type, body: JSON.stringify({ hello: idemKey }) });

interface Impl {
  name: string;
  make(opts: { clock: ClockPort; maxAttempts?: number; leaseMs?: number; baseRetryMs?: number }): { bus: DeliveryPort; cleanup(): void };
}

const IMPLS: Impl[] = [
  {
    name: "memory (no bus at all)",
    make: (o) => ({ bus: new MemoryDelivery(o), cleanup: () => {} }),
  },
  {
    name: "sqlite spool",
    make: (o) => {
      // deliberately a path two levels below a directory that does not exist yet
      const dir = mkdtempSync(join(tmpdir(), "sc3-spool-"));
      const bus = new Spool(join(dir, "state", "out", "bus.sqlite"), o);
      return { bus, cleanup: () => { bus.close(); rmSync(dir, { recursive: true, force: true }); } };
    },
  },
];

for (const impl of IMPLS) {
  const fresh = (over: { maxAttempts?: number; leaseMs?: number; baseRetryMs?: number } = {}) => {
    const clock = fixedClock();
    return { clock, ...impl.make({ clock, ...over }) };
  };

  test(`${impl.name}: a message goes in and comes out once`, () => {
    const { bus, cleanup } = fresh();
    assert.equal(bus.enqueue("worker", wire("k1")), true);
    const claimed = bus.claimNext("worker");
    assert.equal(JSON.parse(claimed?.body ?? "{}").hello, "k1");
    bus.complete(claimed!.seq);
    assert.equal(bus.claimNext("worker"), undefined);
    cleanup();
  });

  test(`${impl.name}: a message may be told to wait for its time, and is no backlog until then`, () => {
    const { bus, clock, cleanup } = fresh();
    assert.equal(bus.enqueue("worker", wire("later"), 60_000), true);
    assert.equal(bus.enqueue("worker", wire("later"), 1), false, "the same key is the same message, whenever it is due");
    assert.deepEqual([bus.depth("worker"), bus.ready(), bus.claimNext("worker")], [0, [], undefined]);
    assert.deepEqual(bus.waiting("worker"), { count: 1, nextMs: clock.now() + 60_000 });
    clock.advance(60_000);
    assert.deepEqual(bus.ready(), ["worker"]);
    const claimed = bus.claimNext("worker")!;
    assert.equal(claimed.attempts, 0);
    assert.deepEqual([bus.depth("worker"), bus.waiting("worker")], [1, { count: 0 }], "in work it counts like any other");
    assert.equal(bus.fail(claimed.seq, claimed.attempts), "retry");
    assert.deepEqual([bus.depth("worker"), bus.waiting("worker").count], [1, 0], "and what is tried again is owed, not planned");
    cleanup();
  });

  test(`${impl.name}: the same idempotency key is refused, however many times it arrives`, () => {
    const { bus, cleanup } = fresh();
    assert.equal(bus.enqueue("worker", wire("k1")), true);
    assert.equal(bus.enqueue("worker", wire("k1")), false);
    assert.equal(bus.enqueue("worker", wire("k1")), false);
    assert.equal(bus.depth("worker"), 1);
    assert.equal(bus.isDuplicate("worker", "k1"), true);
    cleanup();
  });

  test(`${impl.name}: a message rings, so that nobody has to come and look`, async () => {
    const { bus, cleanup } = fresh();
    let rang = 0;
    const heard = async (what: string): Promise<void> => {
      for (const end = Date.now() + 2000; !rang; await new Promise((r) => setTimeout(r, 2))) assert.ok(Date.now() < end, `not heard: ${what}`);
      await new Promise((r) => setTimeout(r, 20)); // one ring may be heard twice
      rang = 0;
    };
    const stop = bus.onWork(() => rang++);
    bus.enqueue("a", wire("k1"));
    await heard("a new message");
    const { seq, attempts } = bus.claimNext("a")!;
    bus.defer(seq, attempts, 5000);
    await heard("one that was put off: whoever sleeps has to set another alarm");
    bus.enqueue("a", wire("k1"));
    bus.ready();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(rang, 0, "neither a message that is known already nor a question rings");
    stop();
    bus.enqueue("a", wire("k2"));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(rang, 0, "whoever has stopped listening hears nothing");
    cleanup();
  });

  test(`${impl.name}: it says when the next message comes due by itself`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    assert.equal(bus.nextDueMs(), undefined);
    bus.enqueue("a", wire("later"), 60_000);
    assert.equal(bus.nextDueMs(), clock.now() + 60_000);
    bus.enqueue("b", wire("now"));
    assert.equal(bus.nextDueMs(), clock.now() + 60_000, "what can be taken now is not waited for");
    bus.claimNext("b");
    assert.equal(bus.nextDueMs(), clock.now() + 1000, "a holder may die, and then its message is free");
    cleanup();
  });

  test(`${impl.name}: it shows the message that lies there and that nobody takes`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    assert.equal(bus.untaken("a"), undefined);
    const put = clock.now();
    bus.enqueue("a", wire("k1", "task.demo.first"));
    clock.advance(5000);
    bus.enqueue("a", wire("k2"));
    assert.deepEqual(bus.untaken("a"), { type: "task.demo.first", idemKey: "k1", sinceMs: put });
    const { seq, attempts } = bus.claimNext("a")!;
    assert.equal(bus.untaken("a"), undefined, "the worker is at its first message, and the second one waits its turn");
    bus.defer(seq, attempts, 60_000);
    assert.equal(bus.untaken("a")?.idemKey, "k2");
    bus.complete(bus.claimNext("a")!.seq);
    assert.equal(bus.untaken("a"), undefined, "what was put off is not due");
    clock.advance(60_000);
    assert.deepEqual([bus.untaken("a")?.idemKey, bus.untaken("a")?.sinceMs], ["k1", clock.now()], "it lies there since it came due, not since it was sent");
    cleanup();
  });

  test(`${impl.name}: it can say who has something to do right now, without claiming it`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    assert.deepEqual(bus.ready(), []);
    bus.enqueue("a", wire("k1"));
    bus.enqueue("a", wire("k2"));
    bus.enqueue("b", wire("k1"));
    assert.deepEqual(bus.ready().sort(), ["a", "b"]);
    const b = bus.claimNext("b")!;
    assert.deepEqual(bus.ready(), ["a"], "b's only message is in work");
    clock.advance(1001);
    assert.deepEqual(bus.ready().sort(), ["a", "b"], "and its holder is gone");
    bus.defer(bus.claimNext("b")!.seq, b.attempts + 1, 60_000);
    assert.deepEqual(bus.ready(), ["a"], "what was put off is not to do now");
    cleanup();
  });

  test(`${impl.name}: the same key for a DIFFERENT cell is a different message`, () => {
    const { bus, cleanup } = fresh();
    assert.equal(bus.enqueue("a", wire("k1")), true);
    assert.equal(bus.enqueue("b", wire("k1")), true);
    cleanup();
  });

  test(`${impl.name}: a claim nobody finished is reclaimable once its lease expires`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    bus.enqueue("worker", wire("k1"));
    const first = bus.claimNext("worker");
    assert.equal(bus.claimNext("worker"), undefined, "still leased");
    (clock as ReturnType<typeof fixedClock>).advance(1001);
    const second = bus.claimNext("worker");
    assert.equal(second?.seq, first?.seq);
    assert.equal(second?.attempts, 1, "the reclaim counts as an attempt");
    cleanup();
  });

  test(`${impl.name}: a message that keeps killing its worker is buried, not looped forever`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 100, maxAttempts: 3 });
    bus.enqueue("worker", wire("poison"));
    for (let i = 0; i < 5; i++) {
      bus.claimNext("worker");
      (clock as ReturnType<typeof fixedClock>).advance(101);
    }
    assert.equal(bus.claimNext("worker"), undefined);
    assert.equal(bus.deadCount("worker"), 1);
    cleanup();
  });

  test(`${impl.name}: failure backs off, then gives up`, () => {
    const { bus, clock, cleanup } = fresh({ maxAttempts: 3, baseRetryMs: 10 });
    bus.enqueue("worker", wire("k1"));
    let verdict: "retry" | "dead" | "stale" = "retry";
    for (let i = 0; i < 3 && verdict === "retry"; i++) {
      const c = bus.claimNext("worker");
      assert.ok(c, `attempt ${i} should find the message`);
      verdict = bus.fail(c.seq);
      (clock as ReturnType<typeof fixedClock>).advance(10_000);
    }
    assert.equal(verdict, "dead");
    assert.equal(bus.deadCount("worker"), 1);
    cleanup();
  });

  test(`${impl.name}: depth counts what is owed, and only that`, () => {
    const { bus, cleanup } = fresh();
    bus.enqueue("worker", wire("a"));
    bus.enqueue("worker", wire("b"));
    assert.equal(bus.depth("worker"), 2);
    const c = bus.claimNext("worker");
    assert.equal(bus.depth("worker"), 2, "in flight is still owed");
    bus.complete(c!.seq);
    assert.equal(bus.depth("worker"), 1);
    cleanup();
  });

  test(`${impl.name}: outputs are readable from a cursor, so a late consumer misses nothing`, () => {
    const { bus, cleanup } = fresh();
    assert.equal(bus.lastOutputSeq("producer"), 0);
    bus.recordOutput("producer", wire("o1", "task.done"));
    const cursor = bus.lastOutputSeq("producer");
    bus.recordOutput("producer", wire("o2", "task.done"));
    assert.deepEqual(
      bus.outputsSince("producer", cursor).map((o) => JSON.parse(o.body).hello),
      ["o2"],
    );
    cleanup();
  });

  // The rule that cost v2 a forged cell reaching into the bus with its own DELETE.
  test(`${impl.name}: prune forgets settled history and nothing else`, () => {
    const { bus, clock, cleanup } = fresh();
    bus.enqueue("worker", wire("done"));
    bus.complete(bus.claimNext("worker")!.seq);
    bus.enqueue("worker", wire("pending"));
    bus.enqueue("worker", wire("inflight"));
    bus.claimNext("worker");
    bus.enqueue("worker", wire("dead"));
    const d = bus.claimNext("worker");
    // burn its attempts without advancing past the lease, so it dies by failure not reclaim
    for (let i = 0; i < 5; i++) {
      try {
        bus.fail(d!.seq);
      } catch {
        break;
      }
    }
    (clock as ReturnType<typeof fixedClock>).advance(60_000);
    const removed = bus.prune(clock.now());
    assert.equal(removed.messages, 1, "only the done one");
    assert.equal(bus.deadCount("worker"), 1, "a dead letter is the only trace of a poison message");
    assert.ok(bus.depth("worker") >= 1, "unfinished work is still owed to someone");
    cleanup();
  });

  test(`${impl.name}: what lies in the queue can be dropped by hand, and nothing in work, planned or given up goes with it`, () => {
    const { bus, clock, cleanup } = fresh({ maxAttempts: 1 });
    bus.enqueue("worker", wire("in-work", "task.scan"));
    const held = bus.claimNext("worker")!;
    bus.enqueue("worker", wire("given-up", "task.scan"));
    const poison = bus.claimNext("worker")!;
    bus.fail(poison.seq, poison.attempts);
    bus.enqueue("worker", wire("old", "task.scan"));
    clock.advance(60_000);
    bus.enqueue("worker", wire("new", "task.scan"));
    bus.enqueue("worker", wire("letter", "task.mail"));
    bus.enqueue("worker", wire("planned", "task.scan"), 60_000);
    bus.enqueue("other", wire("old", "task.scan"));

    const lying = bus.lying("worker");
    assert.deepEqual(lying.map((l) => [l.idemKey, l.type, l.createdMs, l.attempts]), [
      ["old", "task.scan", clock.now() - 60_000, 0],
      ["new", "task.scan", clock.now(), 0],
      ["letter", "task.mail", clock.now(), 0],
    ]);
    assert.deepEqual(bus.holding(), ["other", "worker"]);

    // between the look and the act somebody takes the oldest one: it is in work now, and stays
    const taken = bus.claimNext("worker", "old")!;
    assert.deepEqual(bus.drop("worker", lying.filter((l) => l.type === "task.scan").map((l) => l.seq)), [lying[1]!.seq]);
    assert.deepEqual(bus.drop("other", [lying[2]!.seq]), [], "a message of another worker is not touched");
    assert.deepEqual(bus.drop("worker", [held.seq, poison.seq, taken.seq]), []);

    assert.equal(bus.complete(held.seq, held.attempts), true);
    assert.equal(bus.complete(taken.seq, taken.attempts), true);
    assert.deepEqual([bus.lying("worker").map((l) => l.idemKey), bus.depth("worker"), bus.deadCount("worker"), bus.waiting("worker").count], [["letter"], 1, 1, 1]);
    assert.equal(bus.enqueue("worker", wire("new", "task.scan")), false, "a dropped message is remembered: its repeat does not bring it back");
    cleanup();
  });

  test(`${impl.name}: a dropped message is forgotten with the settled ones`, () => {
    const { bus, clock, cleanup } = fresh();
    bus.enqueue("worker", wire("k1"));
    bus.drop("worker", bus.lying("worker").map((l) => l.seq));
    clock.advance(1000);
    assert.equal(bus.prune(clock.now()).messages, 1);
    assert.equal(bus.isDuplicate("worker", "k1"), false);
    cleanup();
  });

  test(`${impl.name}: THE FENCE — a live but LATE copy cannot settle work somebody else now owns`, () => {
    // The sequence this exists to stop: copy A claims a message · A goes slow · the lease expires · copy B
    // reclaims it and starts working · A finishes and marks it done · B finishes and marks it done again.
    // One message, two workers, and the store agreed with both. `attempts` is the fence: a reclaim
    // increments it, so A's number no longer matches and A is TOLD rather than silently believed.
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    bus.enqueue("worker", wire("k1"));

    const a = bus.claimNext("worker")!;
    (clock as ReturnType<typeof fixedClock>).advance(1001); // A is slow; its lease expires
    const b = bus.claimNext("worker")!;
    assert.equal(b.seq, a.seq, "the same message came back to somebody else");
    assert.equal(b.attempts, a.attempts + 1, "and the reclaim is what moves the fence");

    assert.equal(bus.complete(a.seq, a.attempts), false, "A finishing late must not close B's work");
    assert.equal(bus.fail(a.seq, a.attempts), "stale", "and A failing late must not burn B's attempt");
    assert.equal(bus.depth("worker"), 1, "the message is still owed: B has it");

    assert.equal(bus.complete(b.seq, b.attempts), true, "B, who actually owns it, settles it");
    assert.equal(bus.depth("worker"), 0);
    cleanup();
  });

  test(`${impl.name}: work put back for later waits without losing an attempt`, () => {
    const { bus, clock, cleanup } = fresh({ maxAttempts: 2 });
    const advance = (ms: number) => (clock as ReturnType<typeof fixedClock>).advance(ms);
    bus.enqueue("worker", wire("k1"));
    for (let i = 0; i < 10; i++) {
      const c = bus.claimNext("worker")!;
      assert.equal(c.attempts, 0, "not now is not a failure");
      assert.equal(bus.defer(c.seq, c.attempts, 1000), true);
      assert.equal(bus.claimNext("worker"), undefined, "and it is not offered again before its time");
      advance(1000);
    }
    assert.equal(bus.deadCount("worker"), 0);
    assert.equal(bus.depth("worker"), 1, "still owed");
    cleanup();
  });

  test(`${impl.name}: a renewed lease keeps the message with the copy that is still working on it`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    const advance = (ms: number) => (clock as ReturnType<typeof fixedClock>).advance(ms);
    bus.enqueue("worker", wire("k1"));
    const a = bus.claimNext("worker")!;
    for (let i = 0; i < 3; i++) {
      advance(900);
      assert.equal(bus.renew(a.seq, a.attempts), true);
    }
    assert.equal(bus.claimNext("worker"), undefined, "2.7 s into a 1 s lease, and nobody else got it");
    advance(1001);
    const b = bus.claimNext("worker")!;
    assert.equal(bus.renew(a.seq, a.attempts), false, "too late: another copy owns it, and the old one is told");
    assert.equal(bus.defer(a.seq, a.attempts, 1), false, "the same fence");
    assert.equal(bus.complete(b.seq, b.attempts), true);
    assert.equal(bus.renew(b.seq, b.attempts), false, "a settled message has no lease");
    cleanup();
  });

  test(`${impl.name}: a caller can claim its own message past older ones`, () => {
    const { bus, cleanup } = fresh();
    bus.enqueue("worker", wire("old"));
    bus.enqueue("worker", wire("mine"));
    assert.equal(JSON.parse(bus.claimNext("worker", "mine")!.body).hello, "mine");
    assert.equal(bus.claimNext("worker", "mine"), undefined, "already taken");
    assert.equal(JSON.parse(bus.claimNext("worker")!.body).hello, "old", "the older one kept its place");
    cleanup();
  });

  // Every deadline in this store is a wall-clock instant, and a wall clock is not monotonic. One NTP
  // correction backwards and nothing expires any more: the copy holding this message died, but its
  // lease now runs an hour longer than it was written for, and no other copy may touch the work.
  // The organism does not crash — it goes quiet, which is worse to diagnose.
  test(`${impl.name}: a clock yanked BACKWARDS must not freeze a lease`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    const advance = (ms: number) => (clock as ReturnType<typeof fixedClock>).advance(ms);
    bus.enqueue("worker", wire("k1"));

    const a = bus.claimNext("worker")!;
    advance(-3_600_000); // NTP steps the wall clock an hour into the past mid-run

    assert.equal(bus.claimNext("worker"), undefined, "the jump must not SHORTEN the lease either — 1 s was 1 s");
    advance(1001);
    const b = bus.claimNext("worker");
    assert.equal(b?.seq, a.seq, "and after the second it was owed, the message comes back");
    assert.equal(b?.attempts, a.attempts + 1, "as an ordinary reclaim, counted");
    cleanup();
  });

  // The other direction needs no repair, and it is worth a test saying so: a forward jump only makes
  // deadlines arrive early, and an early reclaim is exactly what the fence above is there to survive.
  test(`${impl.name}: a clock yanked FORWARDS just expires the lease early, which is safe`, () => {
    const { bus, clock, cleanup } = fresh({ leaseMs: 1000 });
    bus.enqueue("worker", wire("k1"));
    const a = bus.claimNext("worker")!;
    (clock as ReturnType<typeof fixedClock>).advance(3_600_000);
    const b = bus.claimNext("worker")!;
    assert.equal(b.seq, a.seq);
    assert.equal(bus.complete(a.seq, a.attempts), false, "the late holder is still fenced out");
    cleanup();
  });

  // A backwards jump that lands between two retries must not extend the backoff either.
  test(`${impl.name}: a clock yanked BACKWARDS must not freeze a retry backoff`, () => {
    const { bus, clock, cleanup } = fresh({ maxAttempts: 5, baseRetryMs: 1000, leaseMs: 60_000 });
    const advance = (ms: number) => (clock as ReturnType<typeof fixedClock>).advance(ms);
    bus.enqueue("worker", wire("k1"));
    const c = bus.claimNext("worker")!;
    assert.equal(bus.fail(c.seq, c.attempts), "retry"); // next_retry_at = now + 1000

    advance(-3_600_000);
    assert.equal(bus.claimNext("worker"), undefined, "still backing off, and for the same 1 s");
    advance(1001);
    assert.ok(bus.claimNext("worker"), "the backoff ended when it was meant to");
    cleanup();
  });
}

// A scar, not a feature: SQLite will not create a missing directory, and a freshly landed release
// has no out/ at all because deployment data never travels inside the package. A brand-new organism
// could not open its own wire until this mkdir existed (found by the landing health gate, 2026-07-31).
test("the spool creates its own directory — a new organism must be able to open its wire", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-fresh-"));
  const path = join(dir, "does", "not", "exist", "bus.sqlite");
  const bus = new Spool(path);
  assert.equal(existsSync(path), true);
  bus.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a pause: nobody is offered anything, whoever is at work finishes, and it is over by itself", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-pause-"));
  const clock = fixedClock();
  const [bus, other] = [0, 0].map(() => new Spool(join(dir, "bus.sqlite"), { clock })) as [Spool, Spool];
  for (const k of ["k1", "k2"]) bus.enqueue("worker", wire(k));
  const at = bus.claimNext("worker")!;
  other.pause({ untilMs: clock.now() + 5000, why: "a copy is being made" });
  assert.deepEqual([bus.paused(), bus.ready(), bus.claimNext("worker"), bus.atWork()], ["a copy is being made", [], undefined, ["worker"]]);
  assert.equal(bus.complete(at.seq, at.attempts), true);
  assert.deepEqual([bus.atWork(), bus.enqueue("worker", wire("k3"))], [[], true]);
  clock.advance(5001);
  assert.deepEqual([bus.paused(), bus.ready(), bus.claimNext("worker")?.seq], [undefined, ["worker"], 2]);
  other.pause({ untilMs: Number.MAX_SAFE_INTEGER, why: "it lives elsewhere" });
  assert.equal(bus.claimNext("worker"), undefined);
  other.pause();
  assert.equal(bus.claimNext("worker")?.seq, 3);
  bus.bury(3);
  assert.deepEqual([bus.owed().map((m) => m.seq), bus.deadCount("worker")], [[2], 1]);
  bus.close();
  other.close();
  rmSync(dir, { recursive: true, force: true });
});
