// `once`: an action outside that must not happen twice (2026-12-23, the idea is AgentRun's `replay: "never"`).
//
// Retrying is safe inside, where a second write of the same file changes nothing. A letter is not like that. Measured
// before: killed after the letter had gone and before the message was settled, the next copy sent it again.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryProgress } from "@stem-cell/medium";
import { parseManifest } from "../src/manifest.js";
import { humanInbox } from "../src/projections.js";
import type { StepContext, StepResult } from "../src/steps.js";
import { code, organism, thinker, type Organism } from "./fixture.js";

type Do = (ctx: StepContext) => StepResult | Promise<StepResult>;
const loading = (steps: Record<string, Do>) => ({ loadModule: async (path: string) => async (ctx: StepContext) => steps[/([\w-]+)\.mjs$/.exec(path)![1]!]!(ctx) });
const never = (): Promise<never> => new Promise(() => {});
const turn = (): Promise<void> => new Promise((done) => setImmediate(done));

const SENDER = (steps: string): string => thinker(steps, { name: "sender", head: 'effects = ["external.send"]' });
const GRANT = { grants: ["external.send" as const] };

async function sender(o: Organism, progress: MemoryProgress, steps: Record<string, Do>) {
  return o.open("sender", { model: { name: "none", call: never }, progress }, { ...GRANT, ...loading(steps) });
}
async function dies(o: Organism, cell: Awaited<ReturnType<typeof sender>>): Promise<void> {
  void cell.pump();
  for (let i = 0; i < 20; i++) await turn();
  o.medium.clock.advance(10 * 60_000);
}

test("killed after the letter went: whoever takes over knows it went", async () => {
  const o = organism();
  o.write("sender", SENDER(code("send", "once = true") + code("note")));
  const progress = new MemoryProgress(o.medium.clock);
  let sent = 0;
  const send: Do = () => ({ output: { id: `letter ${++sent}` } });
  const first = await sender(o, progress, { send, note: never });
  o.ask(first, "a");
  await dies(o, first);
  let noted: unknown;
  const [r] = await (await sender(o, progress, { send, note: (ctx) => { noted = ctx.state.send; return { output: {} }; } })).pump();
  assert.equal(r!.status, "ok");
  assert.equal(sent, 1);
  assert.deepEqual(noted, { id: "letter 1" });
  o.cleanup();
});

test("killed in the middle of sending: nobody knows, so a person is asked and nothing is sent again", async () => {
  const o = organism();
  o.write("sender", SENDER(code("send", "once = true")));
  const progress = new MemoryProgress(o.medium.clock);
  let sent = 0;
  const first = await sender(o, progress, { send: () => { sent++; return never(); } });
  o.ask(first, "a");
  await dies(o, first);
  const [r] = await (await sender(o, progress, { send: () => { sent++; return { output: {} }; } })).pump();
  assert.equal(r!.status, "needs_human");
  assert.equal(sent, 1);
  assert.match(humanInbox(o.medium.journal)[0]!.note!, /"send".*look whether it happened/s);
  assert.equal(o.medium.delivery.depth("sender"), 0, "and the message does not come back by itself");
  o.cleanup();
});

test("a step that says it failed is tried again: it knows that nothing went out", async () => {
  const o = organism();
  o.write("sender", SENDER(code("send", "once = true")));
  let tries = 0;
  const cell = await sender(o, new MemoryProgress(o.medium.clock), { send: () => { if (++tries < 3) throw new Error("the server is busy"); return { output: {} }; } });
  o.ask(cell, "a");
  const statuses: string[] = [];
  for (let i = 0; i < 3; i++) {
    statuses.push((await cell.pump())[0]!.status);
    o.medium.clock.advance(3_600_000);
  }
  assert.deepEqual(statuses, ["failed", "failed", "ok"]);
  o.cleanup();
});

test("when a later step fails, the retry does not send again", async () => {
  const o = organism();
  o.write("sender", SENDER(code("send", "once = true") + code("note")));
  let sent = 0;
  let notes = 0;
  const cell = await sender(o, new MemoryProgress(o.medium.clock), { send: () => ({ output: { n: ++sent } }), note: () => { if (++notes < 3) throw new Error("the disk is full"); return { output: {} }; } });
  o.ask(cell, "a");
  for (let i = 0; i < 3; i++) {
    await cell.pump();
    o.medium.clock.advance(3_600_000);
  }
  assert.deepEqual([sent, notes], [1, 3]);
  o.cleanup();
});

test("a worker that dies without an answer may have sent it: a person is asked, not the retry", async () => {
  const o = organism();
  o.write("sender", SENDER('\n[[steps]]\nname = "send"\nexecutor = "code"\nworker = "node steps/send.mjs"\nonce = true\n'), {
    "steps/send.mjs": `import { appendFileSync } from "node:fs"; appendFileSync("sent.log", "x"); process.exit(3);`,
  });
  const cell = await sender(o, new MemoryProgress(o.medium.clock), {});
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.status, "needs_human");
  assert.match(r!.error!, /look whether it happened/);
  o.cleanup();
});

test("only for the messages it names: the same step may be harmless for another type", async () => {
  const o = organism();
  o.write("sender", SENDER(code("send", 'once = ["task.demo.other"]')).replace('consumes = ["task.demo.asked"]', 'consumes = ["task.demo.asked", "task.demo.other"]'));
  const progress = new MemoryProgress(o.medium.clock);
  let polled = 0;
  const first = await sender(o, progress, { send: () => { polled++; return never(); } });
  o.ask(first, "a");
  await dies(o, first);
  const [r] = await (await sender(o, progress, { send: () => { polled++; return { output: {} }; } })).pump();
  assert.deepEqual([r!.status, polled], ["ok", 2]);
  o.cleanup();
});

test("a copy that lost its message does not act", async () => {
  const o = organism();
  o.write("sender", SENDER(code("think") + code("send", "once = true")));
  const progress = new MemoryProgress(o.medium.clock);
  let wake = (): void => {};
  let sent = 0;
  const first = await sender(o, progress, { think: () => new Promise((done) => { wake = () => done({ output: {} }); }), send: () => { sent++; return { output: {} }; } });
  o.ask(first, "a");
  const slept = first.pump();
  for (let i = 0; i < 20; i++) await turn();
  o.medium.clock.advance(10 * 60_000);
  const second = await sender(o, progress, { think: () => ({ output: {} }), send: () => { sent++; return never(); } });
  void second.pump();
  for (let i = 0; i < 20; i++) await turn();
  wake();
  assert.equal((await slept)[0]!.staleClaim, true);
  assert.equal(sent, 1);
  o.cleanup();
});

test("the manifest refuses a `once` that could not hold", () => {
  const bad = (steps: string): string[] => {
    try {
      parseManifest(SENDER(steps));
      return [];
    } catch (e) {
      return [(e as Error).message];
    }
  };
  assert.deepEqual(bad(code("send", "once = true")), []);
  assert.match(bad('\n[[steps]]\nname = "t"\nexecutor = "ai"\nprompt = "p"\nonce = true\n').join(), /once.*code step/);
  assert.match(bad(code("send", 'once = ["task.demo.unknown"]')).join(), /task\.demo\.unknown/);
  assert.match(bad(code("send", 'once = "yes"')).join(), /once must be true or a list/);
  assert.match(bad(code("send", 'once = true\nprompt = "p"')).join(), /once.*prompt/);
});
