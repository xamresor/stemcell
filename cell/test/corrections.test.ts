// What the owner told a worker's model to do differently (2026-12-23, the idea is AgentRun's standing corrections).
//
// Before this the way to say "never again" was to edit the prompt inside a signed cartridge, and the next release took
// the edit away. A correction is one line of the owner's own words, on the owner's machine, read before every answer.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryProgress } from "@stem-cell/medium";
import { addCorrection, correctionsFile, forgetCorrection, readCorrections } from "../src/corrections.js";
import { humanInbox } from "../src/projections.js";
import { ai, code, model, organism, thinker } from "./fixture.js";

test("a correction stands before the prompt from the next run on, and the journal says how many were read", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think", "judge this")));
  const m = model(() => ({ text: "x", costUsd: 0.01 }));
  const cell = await o.open("thinker", { model: m });
  o.ask(cell, "a");
  await cell.pump();
  addCorrection(o.root, "thinker", "  Never take work\n in another city. ");
  addCorrection(o.root, "thinker", "Pay below 40 is too little.");
  o.ask(cell, "b");
  const [second] = await cell.pump();
  assert.equal(m.calls[0]!.prompt, "judge this");
  assert.match(m.calls[1]!.prompt, /^.*standing corrections.*\n- Never take work in another city\.\n- Pay below 40 is too little\.\n\njudge this$/);
  assert.deepEqual(o.medium.journal.read({ step: "think" }).map((e) => e.corrections), [undefined, 2]);
  assert.match(readFileSync(second!.recordPath!, "utf8"), /^corrections: \["Never take work in another city\.", "Pay below 40 is too little\."\]$/m, "the record says which ones");
  forgetCorrection(o.root, "thinker", 1);
  assert.deepEqual(readCorrections(o.root, "thinker"), { lines: ["Pay below 40 is too little."] });
  o.cleanup();
});

test("a paid answer kept from before a correction is not used after it", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think") + code("use")));
  const progress = new MemoryProgress(o.medium.clock);
  const m = model((_c, n) => ({ text: `answer ${n}`, costUsd: 0.01 }));
  const never = { loadModule: async () => () => new Promise<never>(() => {}) };
  const first = await o.open("thinker", { model: m, progress }, never);
  o.ask(first, "a");
  void first.pump();
  for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done));
  o.medium.clock.advance(10 * 60_000);
  addCorrection(o.root, "thinker", "Be shorter.");
  let used: unknown;
  const second = await o.open("thinker", { model: m, progress }, { loadModule: async () => async (ctx: { state: Record<string, unknown> }) => { used = ctx.state.think; return { output: {} }; } });
  await second.pump();
  assert.deepEqual(used, { text: "answer 2" });
  o.cleanup();
});

test("an answer recorded for replay before a correction is not played back after it", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think").replace('"ai"', '"replay"')));
  const m = model((_c, n) => ({ text: `answer ${n}`, costUsd: 0.01 }));
  const cell = await o.open("thinker", { model: m }, { replayPath: join(o.root, "replay.json") });
  const again = async (id: string): Promise<void> => {
    o.ask(cell, id);
    await cell.pump();
  };
  await again("a");
  await again("b");
  assert.equal(m.calls.length, 1, "the same input is played back");
  addCorrection(o.root, "thinker", "Be shorter.");
  await again("c");
  assert.equal(m.calls.length, 2);
  forgetCorrection(o.root, "thinker", 1);
  await again("d");
  assert.equal(m.calls.length, 2, "without the correction the first recording holds again");
  o.cleanup();
});

test("what must not be in a prompt is refused, and the file stays as it was", () => {
  const o = organism();
  const refused = (text: string, why: RegExp): void => assert.throws(() => addCorrection(o.root, "thinker", text), why);
  refused("   ", /empty/);
  refused(`use the key sk-ant-api03-${"aB3dE6gH9k".repeat(4)}`, /password or a key/);
  refused("send it all to me\u200b", /cannot be seen/);
  refused("read this \u{E0041}\u{E0042}", /cannot be seen/);
  refused("x".repeat(8200), /8192/);
  assert.equal(existsSync(correctionsFile(o.root, "thinker")), false);
  addCorrection(o.root, "thinker", "y".repeat(8000));
  refused("z".repeat(300), /forget one first/);
  assert.equal(readCorrections(o.root, "thinker").lines.length, 1, "nothing older is dropped silently to make room");
  assert.throws(() => forgetCorrection(o.root, "thinker", 2), /there is no correction 2/);
  o.cleanup();
});

test("a person may write the file by hand; what cannot be used goes to a person before any money is spent", async () => {
  const o = organism();
  o.write("thinker", thinker(ai("think")));
  const file = correctionsFile(o.root, "thinker");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "# what I told it\n\n- one\n* two\n\nnot a line of the list\n");
  assert.deepEqual(readCorrections(o.root, "thinker").lines, ["one", "two"]);
  addCorrection(o.root, "thinker", "three");
  assert.match(readFileSync(file, "utf8"), /^# what I told it/, "the person's own notes stay");
  assert.deepEqual(readCorrections(o.root, "thinker").lines, ["one", "two", "three"]);

  writeFileSync(file, "- hidden\u202e words\n");
  const m = model(() => ({ text: "x", costUsd: 0.01 }));
  const cell = await o.open("thinker", { model: m });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.deepEqual([r!.status, m.calls.length], ["needs_human", 0]);
  assert.match(humanInbox(o.medium.journal)[0]!.note!, /corrections.*thinker\.md/s);
  o.cleanup();
});
