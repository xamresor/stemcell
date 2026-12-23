// A worker may die at any moment: the power goes, the system kills it, somebody stops it. Here it dies at every one:
// before and after each thing it writes into its stores, one life after another (2026-12-23, the idea is AgentRun's
// crash sweep).
//
// The dead copy writes nothing more and does nothing more: that is what killed means. Then ten minutes pass, and
// another copy opens the same stores. Whatever the moment was, the letter may not go twice and nothing may get lost,
// and the few moments at which a crash still costs something are written down below, so that no new one comes quietly.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryProgress, ModelFailure, type Medium } from "@stem-cell/medium";
import { humanInbox } from "../src/projections.js";
import { StaticRegistry } from "../src/registry.js";
import type { StepContext, StepResult } from "../src/steps.js";
import { ai, code, model, organism, thinker } from "./fixture.js";

const PRICE = 0.01;
const TOML = thinker(ai("write") + code("send", "once = true") + code("note"), { head: 'effects = ["external.send"]' }).replace("produces = []", 'produces = ["task.demo.sent"]');
const REGISTRY = new StaticRegistry([
  { name: "thinker", domain: "demo", workflow: "think", consumes: ["task.demo.asked"], produces: ["task.demo.sent"], cell_contract_version: 1 },
  { name: "reader", domain: "demo", workflow: "read", consumes: ["task.demo.sent"], produces: [], cell_contract_version: 1 },
]);

/** The stores as a copy sees them that dies at its `at`-th write: before it is written, or right after. */
function mortal(m: Medium, at: number, side: "before" | "after") {
  const life = { dead: false, writes: [] as string[], check: (): void => { if (life.dead) throw new Error("dead"); } };
  const port = <T extends object>(name: string, p: T, writes: (keyof T & string)[]): T =>
    new Proxy(p, {
      get(target, key) {
        const f: unknown = Reflect.get(target, key);
        if (typeof f !== "function") return f;
        return (...args: unknown[]) => {
          life.check();
          if (!writes.includes(key as keyof T & string)) return f.apply(target, args) as unknown;
          life.writes.push(`${name}.${String(key)}`);
          life.dead = life.writes.length === at && side === "before";
          life.check();
          const r: unknown = f.apply(target, args);
          life.dead = life.writes.length === at;
          life.check();
          return r;
        };
      },
    });
  const ports: Medium = {
    ...m,
    delivery: port("delivery", m.delivery, ["enqueue", "claimNext", "complete", "fail", "defer", "renew", "recordOutput"]),
    journal: port("journal", m.journal, ["append", "appendDtc"]),
    budget: port("budget", m.budget, ["authorize", "capture", "release", "assume"]),
    progress: port("progress", m.progress!, ["write", "add", "remove"]),
  };
  return { life, ports };
}

/** What goes wrong once, apart from the crash. */
type Trouble = "nothing" | "the model is busy" | "the letter is refused" | "the last step fails";

async function live(trouble: Trouble, at: number, side: "before" | "after" = "after") {
  const o = organism();
  o.write("thinker", TOML);
  const stores: Medium = { ...o.medium, progress: new MemoryProgress(o.medium.clock) };
  const { life, ports } = mortal(stores, at, side);
  let sent = 0;
  let today: Trouble = trouble;
  const once = (t: Trouble): boolean => today === t && (today = "nothing") === "nothing";
  const m = model(() => ({ text: "Dear Sir", costUsd: PRICE }));
  const open = (medium: Medium, check: () => void) => {
    const steps: Record<string, (ctx: StepContext) => StepResult> = {
      send: () => {
        check();
        if (once("the letter is refused")) throw new Error("550 no such mailbox");
        return { output: { letter: ++sent } };
      },
      note: (ctx) => {
        check();
        if (once("the last step fails")) throw new Error("the disk is full");
        return { output: ctx.state.send };
      },
    };
    const ask = async (c: Parameters<typeof m.call>[0]) => {
      check();
      if (once("the model is busy")) throw new ModelFailure("overloaded", { costUsd: 0, retryAfterMs: 60_000 });
      return m.call(c);
    };
    return o.open("thinker", { ...medium, model: { name: "test", call: ask } }, {
      registry: REGISTRY,
      grants: ["external.send"],
      loadModule: async (path) => async (ctx: StepContext) => steps[/([\w-]+)\.mjs$/.exec(path)![1]!]!(ctx),
    });
  };
  o.ask(await open(stores, () => {}), "a");
  const first = await open(ports, life.check);
  await first.pump().catch(() => []);
  const second = await open(stores, () => {});
  for (let i = 0; i < 3; i++) {
    o.medium.clock.advance(10 * 60_000);
    await second.pump();
  }
  const { delivery, budget, journal } = o.medium;
  const end = {
    point: `${side} ${life.writes[at - 1]} ${life.writes.slice(0, at).filter((w) => w === life.writes[at - 1]).length}`,
    writes: life.writes.length,
    sent,
    paid: m.calls.length,
    counted: budget.spent() + budget.assumed(),
    left: budget.remaining(),
    limit: budget.limit(),
    questions: humanInbox(journal).length,
    told: delivery.depth("reader"),
    lost: delivery.depth("thinker") + delivery.deadCount("thinker"),
  };
  o.cleanup();
  return end;
}

/** Every life of one kind, each with its own end; what holds in all of them is checked here. */
async function sweep(trouble: Trouble): Promise<{ askedAPerson: string[]; paidOnceMore: string[] }> {
  const healthy = await live(trouble, Infinity);
  assert.deepEqual([healthy.sent, healthy.questions, healthy.told, healthy.lost], [1, 0, 1, 0]);
  assert.ok(healthy.writes > 5, `${healthy.writes} writes`);
  const askedAPerson: string[] = [];
  const paidOnceMore: string[] = [];
  for (let at = 1; at <= healthy.writes; at++) {
    for (const side of ["before", "after"] as const) {
      const end = await live(trouble, at, side);
      assert.ok(end.sent <= 1, `${end.point}: the letter went ${end.sent} times`);
      assert.equal(end.lost, 0, `${end.point}: work was left behind`);
      assert.equal(end.told + end.questions, 1, `${end.point}: told the next worker ${end.told} times, asked a person ${end.questions} times`);
      assert.ok(end.told === 0 || end.sent === 1, `${end.point}: said it was sent, and it was not`);
      assert.ok(end.counted >= end.paid * PRICE - 1e-9, `${end.point}: ${end.paid} calls were paid for, ${end.counted} counted`);
      assert.ok(Math.abs(end.limit - end.counted - end.left) < 1e-9, `${end.point}: money is still held for nobody`);
      assert.ok(end.paid <= healthy.paid + 1, `${end.point}: paid ${end.paid} times`);
      if (end.questions) askedAPerson.push(end.point);
      if (end.paid > healthy.paid) paidOnceMore.push(end.point);
    }
  }
  return { askedAPerson, paidOnceMore };
}

// The answer was there and not written down yet: it is asked for again, and both calls are counted.
const UNKEPT = ["before budget.capture 1", "after budget.capture 1", "before progress.write 1"];

const DAYS: Record<Trouble, Awaited<ReturnType<typeof sweep>>> = {
  // the letter was begun, and nothing says whether it went
  nothing: { askedAPerson: ["after progress.add 1", "before progress.write 2"], paidOnceMore: UNKEPT },
  "the last step fails": { askedAPerson: ["after progress.add 1", "before progress.write 2"], paidOnceMore: UNKEPT },
  // it was refused, and nothing says that either
  "the letter is refused": { askedAPerson: ["after progress.add 1", "before progress.remove 1"], paidOnceMore: UNKEPT },
  "the model is busy": { askedAPerson: [], paidOnceMore: [] },
};

for (const [trouble, moments] of Object.entries(DAYS)) {
  test(`wherever a worker dies, the letter goes at most once, nothing is lost and the money is counted: ${trouble === "nothing" ? "an ordinary day" : trouble}`, async () => {
    assert.deepEqual(await sweep(trouble as Trouble), moments);
  });
}
