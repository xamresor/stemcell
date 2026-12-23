// Code that this machine has learned from its model's answers (2026-12-23).
//
// What has to hold: the model's answer counts until somebody lets the code answer; the code is checked for ever after; and
// whatever goes wrong with it, the message gets the answer it would have got without it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PureAnswer, PurePort } from "@stem-cell/medium";
import { Quarantine } from "../src/canary.js";
import { DEFAULT_POLICY } from "../src/config.js";
import { answerByCode, asAnswer, codeFile, fingerprint, given, keepVersion, learnedOf, notLearnable, refusedFile, switchTo } from "../src/learned.js";
import { codeIn, examine, isForExam, lessonFor, letAnswer, standingOf, wordsOfOne, wrongWithCode, type SchoolDeps } from "../src/lesson.js";
import { parseManifest, type StepDef } from "../src/manifest.js";
import type { StepContext } from "../src/steps.js";
import { ai, model, organism, thinker, type Organism } from "./fixture.js";

/**
 * The same function without its jail: what the jail itself does is asked in pure.test.ts. A piece of code after `went(n)`
 * is on a way of its own, all the rest every answer goes through.
 */
const here: PurePort = {
  answer: async ({ source, questions }) => {
    const { default: f } = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)) as { default: (q: unknown) => unknown };
    const marks = [...source.matchAll(/went\((\d)\)/g)];
    return questions.map((q): PureAnswer => {
      const gone: number[] = [];
      (globalThis as { went?: (n: number) => boolean }).went = (n) => gone.push(n) > 0;
      try {
        const said = f(q);
        const off = marks.filter((m) => !gone.includes(Number(m[1]))).flatMap((m) => [m.index, m.index + m[0].length]);
        return { said, ran: [0, ...off, source.length] };
      } catch (e) {
        return { failed: (e as Error).message };
      }
    });
  },
};

const COMPARE = '[steps.compare]\nformat = "json"\nequal = ["fit"]\n';
const SORT = ai("sort", "Is this a fit? {{input.text}} The floor is {{config.floor?}}.") + COMPARE;
const FITS = 'export default ({ input }) => ({ fit: input.text.includes("yes") ? "keep" : "drop" });\n';
const say = (text: string) => JSON.stringify({ fit: text.includes("yes") ? "keep" : "drop", why: `about ${text}` });

interface School extends Organism {
  brain: ReturnType<typeof model>;
  quarantine: Quarantine;
  deps: SchoolDeps;
  /** sends the texts through the worker one after another; each is a run of its own */
  runs(...texts: string[]): Promise<void>;
  last(): Record<string, unknown>;
}

function school(toml = SORT, answer: (text: string) => string = say, over: { pure?: PurePort | null; provider?: string } = {}): School {
  const o = organism(100);
  const brain = model((c) => ({ text: answer(/fit\? (.*) The floor/.exec(c.prompt)?.[1] ?? c.prompt), costUsd: 0.1, model: "m-1" }), { provider: over.provider ?? "maker" });
  o.write("thinker", thinker(toml), {}, { floor: 20 });
  const quarantine = new Quarantine(join(o.root, "out", "quarantine.json"));
  const pure = over.pure === null ? {} : { pure: over.pure ?? here };
  let n = 0;
  return {
    ...o,
    brain,
    quarantine,
    deps: { orgRoot: o.root, instanceRoot: o.root, journal: o.medium.journal, policy: DEFAULT_POLICY, quarantine, now: () => o.medium.clock.now(), mine: { provider: "maker" }, modelOf: () => ({ provider: "maker" }), ...pure },
    async runs(...texts) {
      const cell = await o.open("thinker", { model: brain, ...pure }, { quarantine });
      for (const text of texts) {
        o.ask(cell, `m${++n}`, { text });
        await cell.pump();
        o.medium.clock.advance(1000);
      }
    },
    last: () => o.medium.journal.read({ cell: "thinker", step: "sort" }).at(-1) as unknown as Record<string, unknown>,
  };
}

const keep = (s: School, source: string, more: Partial<Parameters<typeof keepVersion>[3]> = {}) =>
  keepVersion(s.root, "thinker", "sort", { source, question: letAsked(s), at: new Date(s.medium.clock.now()).toISOString(), from: 6, exam: { agreed: 2, differed: 0, unsure: 0, failed: 0 }, ...more });
const stepOf = (toml = SORT): StepDef => parseManifest(thinker(toml)).steps[0]!;
const ctxIn = (s: School, text: string): StepContext =>
  ({ input: { text }, state: {}, config: { floor: 20 }, paths: { cellRoot: join(s.root, "genome", "thinker"), instanceRoot: s.root, cellOut: join(s.root, "out", "cells", "thinker"), cellRuns: join(s.root, "runs", "thinker") } }) as unknown as StepContext;
const letAsked = (s: School, floor = 20, corrections: string[] = []): string => (void s, fingerprint(stepOf(), { floor }, corrections));
const many = (n: number, text = (i: number) => `letter ${i} ${i % 2 ? "yes" : "no"}`): string[] => Array.from({ length: n }, (_, i) => text(i));

test("new code runs beside the model for nothing: the model's answer counts, and the journal says which version agreed", async () => {
  const s = school();
  await s.runs("yes to begin with");
  keep(s, FITS);
  await s.runs("yes please");
  assert.deepEqual([s.brain.calls.length, s.last().executor, s.last().shadowMatched, s.last().learned], [2, "shadow", true, 1]);
  s.cleanup();
  // code that nothing has proved yet says so here as well: beside the model it does what it would do in front of it
  const fresh = school();
  keep(fresh, FITS);
  await fresh.runs("yes please", "yes again");
  assert.deepEqual(fresh.medium.journal.read({ cell: "thinker", step: "sort" }).map((e) => [e.unsure, e.shadowMatched]), [[true, undefined], [undefined, true]]);
  fresh.cleanup();
});

test("switched on, the code answers and nobody is paid. What it is not sure of goes to the model", async () => {
  const s = school();
  await s.runs("yes to begin with");
  keep(s, 'export default ({ input }) => input.text.includes("yes") ? { fit: "keep" } : { askModel: "no rule for this" };');
  switchTo(s.root, "thinker", "sort", { state: "on", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  await s.runs("yes please", "a poem");
  const [, sure, unsure] = s.medium.journal.read({ cell: "thinker", step: "sort" });
  assert.deepEqual([sure!.executor, sure!.costUsd, sure!.learned], ["code", undefined, 1]);
  assert.deepEqual([unsure!.unsure, unsure!.costUsd, unsure!.note], [true, 0.1, "the model was asked: no rule for this"]);
  assert.equal(s.brain.calls.length, 2);
  s.cleanup();
});

/** Keeps a letter with "yes", drops one with "no", and knows a third way that no letter has gone yet. */
const THREE_WAYS = `export default ({ input }) => {
  if (input.text.includes("yes")) return went(1) && { fit: "keep" };
  if (input.text.includes("zebra")) return went(2) && { fit: "keep" };
  return went(3) && { fit: "drop" };
};
`;

test("where no answer has proved the way, the model is asked, and its answer counts for the way", async () => {
  const s = school(SORT, say);
  await s.runs("yes 1", "no 1");
  keep(s, THREE_WAYS);
  switchTo(s.root, "thinker", "sort", { state: "on", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  await s.runs("yes 2", "no 2");
  assert.deepEqual([s.last().executor, s.brain.calls.length], ["code", 2], "both ways were gone before, by the answers that were kept");
  await s.runs("a zebra");
  assert.deepEqual([s.last().costUsd, s.last().note, s.last().shadowMatched], [0.1, "the model was asked: line 3 of its code has not proved itself yet", undefined]);
  await s.runs("a zebra");
  assert.equal(s.brain.calls.length, 4, "it was wrong there, so it goes on being asked");
  s.brain.call = async (c) => (s.brain.calls.push(c), { text: '{"fit":"keep"}', costUsd: 0.1 });
  await s.runs(...many(8, () => "a zebra"));
  assert.equal(s.brain.calls.length, 12, "two mistakes are made good by eight right answers");
  await s.runs("a zebra", "yes 3", "no 3");
  assert.deepEqual([s.last().executor, s.brain.calls.length], ["code", 12], "and no other way was closed by them");
  s.cleanup();
});

test("a check that finds a mistake closes the way at once, and an answer to another question proves nothing", async () => {
  const s = school(SORT, (t) => (t.includes("now") ? '{"fit":"drop"}' : say(t)));
  mkdirSync(join(s.root, "config"));
  writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
  await s.runs("yes 1", "no 1");
  keep(s, THREE_WAYS);
  switchTo(s.root, "thinker", "sort", { state: "on", at: new Date(s.medium.clock.now()).toISOString(), question: letAsked(s) });
  await s.runs("yes 2");
  assert.equal(s.last().executor, "code");
  await s.runs("yes now", "yes 3");
  assert.match(String(s.last().note), /line 2 of its code has not proved itself yet/, "two right answers and a wrong one");
  const file = join(s.root, "out", "cells", "thinker", "ways", "sort.json");
  assert.deepEqual((JSON.parse(readFileSync(file, "utf8")) as { all: number[] }).all, [4, 1]);
  s.write("thinker", thinker(SORT), {}, { floor: 30 });
  switchTo(s.root, "thinker", "sort", { state: "on", at: new Date(s.medium.clock.now()).toISOString(), question: letAsked(s, 30) });
  await s.runs("no 4");
  assert.match(String(s.last().note), /its code has not proved itself yet/, "the owner's yes is for the code, and yesterday's letters were asked something else");
  s.cleanup();
});

test("code from another machine is labelled low, whatever the letter was", async () => {
  const s = school();
  await s.runs("yes 1", "no 1");
  keep(s, FITS, { given: "ab12" });
  switchTo(s.root, "thinker", "sort", { state: "on", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  const said = await answerByCode(here, { version: 1, source: FITS, question: letAsked(s), given: "ab12" }, stepOf(), ctxIn(s, "yes 1"), 0.8);
  assert.deepEqual([said.output, said.trust], [{ text: '{"fit":"keep"}' }, { level: "low", reasons: ["code-from:ab12"] }]);
  s.cleanup();
});

test("the journal keeps nobody's words: a reason that the code puts together out of a letter does not get there", async () => {
  const s = school();
  keep(s, 'export default ({ input }) => { if (input.text === "broken") throw new Error(input.text + "!"); return { askModel: `who is ${input.text}?` }; };');
  switchTo(s.root, "thinker", "sort", { state: "on", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  await s.runs("Anna Petersone", "broken");
  assert.deepEqual(s.medium.journal.read({ cell: "thinker", step: "sort" }).map((e) => e.note), ["the model was asked: its code is not sure", "the model was asked: its code broke on this one"]);
  s.cleanup();
});

test("whatever follows reads a learned answer as it reads the model's", () => {
  const step = stepOf();
  const read = (said: unknown, s = step) => asAnswer(s, { said, ran: [] });
  assert.deepEqual(read({ fit: "keep" }), { output: { text: '{"fit":"keep"}' } });
  assert.deepEqual(read({ text: "yes" }), { output: { text: "yes" } });
  assert.deepEqual(read("yes"), { output: { text: "yes" } });
  assert.deepEqual(read([{ id: 1 }, { id: 2 }], stepOf(SORT.replace('"json"', '"jsonl"\nkey = "id"'))), { output: { text: '{"id":1}\n{"id":2}' } });
});

test("another question is another answer: a new prompt, a changed setting or a correction puts the code beside the model again", async () => {
  const s = school();
  keep(s, FITS);
  await s.runs("yes 0");
  switchTo(s.root, "thinker", "sort", { state: "on", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  await s.runs("yes 1");
  assert.equal(s.last().executor, "code");
  s.write("thinker", thinker(SORT), {}, { floor: 30 });
  await s.runs("yes 2");
  assert.equal(s.last().executor, "shadow", "the floor stands in the prompt");
  s.write("thinker", thinker(SORT), {}, { floor: 20, colour: "red" });
  await s.runs("yes 3");
  assert.equal(s.last().executor, "code", "and the colour does not");
  s.write("thinker", thinker(SORT.replace("Is this", "Is that")), {}, { floor: 20 });
  await s.runs("yes 4");
  assert.equal(s.last().executor, "shadow");
  assert.notEqual(letAsked(s), letAsked(s, 20, ["never on Sunday"]));
  s.cleanup();
});

test("no jail on this machine, a lost file, or the owner's no: the step runs as its worker says", async () => {
  const bare = school(SORT, say, { pure: null });
  keep(bare, FITS);
  await bare.runs("yes");
  assert.deepEqual([bare.last().executor, bare.last().learned], ["ai", undefined]);
  bare.cleanup();
  const s = school();
  keep(s, FITS);
  switchTo(s.root, "thinker", "sort", { state: "off", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  await s.runs("yes");
  assert.equal(s.last().executor, "ai");
  s.cleanup();
});

test("code that breaks, or a jail that does not stand after all, costs nobody an answer", async () => {
  const step = stepOf();
  const ctx = { input: { text: "yes" }, state: {}, config: {} } as unknown as StepContext;
  const gone: PurePort = { answer: async () => Promise.reject(new Error("the jail does not stand here")) };
  const code = (source: string) => ({ version: 1, source, question: "q" });
  assert.deepEqual(await answerByCode(gone, code("x"), step, ctx, 0.8), { askModel: "the jail does not stand here" });
  assert.deepEqual(await answerByCode(here, code("export default () => { throw new Error('oh') };"), step, ctx, 0.8), { askModel: "its code broke on this one" });
});

test("two different letters that it gets wrong are enough: the model answers again, and the owner sees why", async () => {
  const s = school(SORT, (t) => (t.includes("now") ? '{"fit":"drop"}' : say(t)));
  mkdirSync(join(s.root, "config"));
  writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
  keep(s, FITS);
  switchTo(s.root, "thinker", "sort", { state: "on", at: new Date(s.medium.clock.now()).toISOString(), question: letAsked(s) });
  await s.runs(...many(12, (i) => `yes ${i}`), "yes now 3");
  assert.equal(s.quarantine.has("thinker", "sort"), false, "one may be the model's mood");
  await s.runs("yes now 4");
  assert.equal(s.quarantine.has("thinker", "sort"), true);
  await s.runs("yes 5");
  assert.equal(s.last().executor, "shadow", "it stands beside the model and can prove itself again");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  assert.equal(s.quarantine.has("thinker", "sort"), false);
  s.cleanup();
});

test("a function is given what the question to the model is made of, and nothing else", () => {
  const step = { ...stepOf(), prompt: "{{state.brief}} {{state.brief.text}} {{input.pay.min}} {{config.floor}} {{input.none?}}" };
  const ctx = { input: { pay: { min: 3, secret: 1 }, name: "Anna" }, state: { brief: { text: "t", more: 1 }, other: 1 }, config: { floor: 20, token: "x" } };
  assert.deepEqual(given(step, ctx), { input: { pay: { min: 3 } }, state: { brief: { text: "t", more: 1 } }, config: { floor: 20 } });
});

test("which steps can never become code is said in words", () => {
  assert.equal(notLearnable(stepOf()), undefined);
  assert.match(notLearnable(stepOf(`${ai("sort")}tools = ["Read"]\nread_dirs = ["/tmp"]\n`))!, /looks something up/);
  assert.match(notLearnable(stepOf(`${ai("sort")}cases = 0\n`))!, /none of its answers are kept/);
  assert.match(notLearnable(stepOf(`${ai("sort")}files_to = "{{paths.cellOut}}/x"\n`))!, /its answer is files/);
});

test("an old version can be taken back, and only the last ten are kept", () => {
  const s = school();
  for (let i = 1; i <= 12; i++) keep(s, `${FITS}// ${i}`);
  const l = learnedOf(s.root, "thinker", "sort")!;
  assert.deepEqual([l.use, l.versions.length, l.versions[0]!.n, l.state], [12, 10, 3, "trying"]);
  assert.equal(existsSync(codeFile(s.root, "thinker", "sort", 2)), false);
  assert.equal(switchTo(s.root, "thinker", "sort", { state: "on", use: 5, at: "2026-12-23T00:00:00.000Z", question: "q" }).use, 5);
  assert.throws(() => switchTo(s.root, "thinker", "sort", { state: "on", use: 2, at: "2026-12-23T00:00:00.000Z", question: "q" }), /has no version 2/);
  s.cleanup();
});

test("the writer sees two answers of three and hears of an exam; what is in it is said to nobody", async () => {
  const s = school();
  await s.runs(...many(12));
  const l = await lessonFor(s.deps, "thinker", "sort");
  const hidden = many(12).filter((_, i) => isForExam({ runId: `m${i + 1}` }));
  assert.ok(hidden.length > 0);
  assert.deepEqual([l.nothing, l.shown, l.exam], [undefined, 12 - hidden.length, hidden.length]);
  for (const text of hidden) assert.ok(!l.examples.includes(`${text}"`), text);
  assert.match(l.examples, /GIVEN: \{"input":\{"text":"letter \d+ (yes|no)"\},"config":\{"floor":20\}\}\nANSWER: \{"fit"/);
  assert.match(l.decision, /have to be right: fit\./);
  assert.match(l.question, /Is this a fit\? \{\{input\.text\}\}/);
  assert.equal(l.now, "None yet.");
  s.cleanup();
});

test("a rare decision is among the examples even when there is no room for all of them", async () => {
  const s = school(`${SORT.replace(COMPARE, `cases = 60\n${COMPARE}`)}`);
  const big = "x".repeat(4000);
  const texts = many(45, (i) => `letter ${i} ${i === 1 || i === 2 ? "yes" : "no"} ${big}`);
  await s.runs(...texts);
  const l = await lessonFor(s.deps, "thinker", "sort");
  assert.ok(l.shown < 45 - l.exam, "not all of them fit");
  assert.match(l.examples, /"fit":"keep"/);
  assert.ok(l.examples.length <= 121_000);
  s.cleanup();
});

test("letters go only to a model that has seen them, or to one that keeps them here", async () => {
  const s = school(SORT, say, { provider: "at home" });
  await s.runs(...many(12));
  assert.match((await lessonFor(s.deps, "thinker", "sort")).nothing!, /12 more went to a model of somebody else, and they are not shown to maker/);
  assert.equal((await lessonFor({ ...s.deps, mine: { provider: "at home" } }, "thinker", "sort")).nothing, undefined);
  assert.equal((await lessonFor({ ...s.deps, mine: { own: true } }, "thinker", "sort")).nothing, undefined);
  s.cleanup();
});

test("why there is nothing to learn here is said before anybody pays", async () => {
  const s = school();
  await s.runs("yes 1", "no 2");
  assert.match((await lessonFor(s.deps, "thinker", "sort")).nothing!, /too few to write from/);
  const { pure: _, ...bare } = s.deps;
  assert.match((await lessonFor(bare, "thinker", "sort")).nothing!, /only in a jail, and this process has none/);
  await assert.rejects(lessonFor(s.deps, "nobody", "sort"), /there is no worker "nobody"/);
  await assert.rejects(lessonFor(s.deps, "thinker", "sing"), /thinker has no step "sing"/);
  s.cleanup();
  const poet = school(ai("sort", "Is this a fit? {{input.text}} The floor"), (t) => `a poem about ${t}`);
  await poet.runs(...many(12));
  assert.match((await lessonFor(poet.deps, "thinker", "sort")).nothing!, /a new text almost every time/);
  poet.cleanup();
});

test("words that stand in one single letter are found: a name is no rule", () => {
  const letters = ["Anna Petersone yes", "yes, please", "no 20267890", "yes no"].map((text) => ({ text }));
  assert.deepEqual(wordsOfOne('({ text }) => text.includes("yes") || /petersone|please/i.test(text) || 20267890', letters, "please answer"), ["20267890", "petersone"]);
});

test("the exam decides: what does better than the code that is there is kept, and it begins beside the model", async () => {
  const s = school();
  await s.runs(...many(15));
  const weak = await examine(s.deps, "thinker", "sort", ['export default ({ input }) => input.text.includes("yes") ? { fit: "keep" } : { askModel: "?" };'], "m-1");
  assert.deepEqual([weak.kept, weak.version], [true, 1]);
  const strong = await examine(s.deps, "thinker", "sort", ["export default () => ({ fit: 'keep' });", FITS]);
  assert.deepEqual([strong.kept, strong.version, strong.exam!.differed, strong.before!.unsure > 0], [true, 2, 0, true]);
  switchTo(s.root, "thinker", "sort", { state: "on", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  const worse = await examine(s.deps, "thinker", "sort", ["export default () => ({ fit: 'keep' });"]);
  assert.equal(worse.kept, false);
  assert.match(worse.said, /so it stays/);
  assert.equal(readFileSync(refusedFile(s.root, "thinker", "sort"), "utf8"), "export default () => ({ fit: 'keep' });\n", "whoever has paid for it may see what it was");
  assert.match((await examine(s.deps, "thinker", "sort", ["export default () => nowhere.at.all;"])).said, /^the new code does not run \(.*nowhere is not defined.*\), and the one there gives/, "that is no matter of right and wrong");
  const l = learnedOf(s.root, "thinker", "sort")!;
  assert.deepEqual([l.use, l.state, l.versions.length, l.versions[0]!.by, l.tried!.share], [2, "on", 2, "m-1", 1], "the try is written down and changes nothing");
  s.cleanup();
});

test("code that gave no answer right is not kept, also where there is no other", async () => {
  const s = school();
  await s.runs(...many(15));
  const none = async (code: string) => {
    const k = await examine(s.deps, "thinker", "sort", [code]);
    assert.deepEqual([k.kept, learnedOf(s.root, "thinker", "sort")!.versions.length], [false, 0]);
    return k.said;
  };
  assert.match(await none("export default () => nowhere.at.all;"), /^the new code does not run \(.*nowhere is not defined.*\), so nothing was kept$/);
  assert.match(await none('export default () => ({ fit: "?" });'), /^the new code gave 0 of \d answers \(not sure in \d\) at the exam, so nothing was kept$/, "what is wrong every time proves no way, so it would only ask the model");
  assert.match(await none('export default () => ({ askModel: "?" });'), /^the new code gave 0 of \d answers \(not sure in \d\) at the exam, so nothing was kept$/);
  s.cleanup();
});

test("a try that found nothing to learn is written down as well, so that nobody asks again after every run", async () => {
  const s = school();
  await s.runs("yes 1", "no 2");
  assert.equal((await examine(s.deps, "thinker", "sort", [])).kept, false);
  const { said, ...tried } = learnedOf(s.root, "thinker", "sort")!.tried!;
  assert.deepEqual(tried, { at: new Date(s.medium.clock.now()).toISOString(), from: 2, share: 0 });
  assert.match(said, /has 2 kept answer\(s\), and that is too few/);
  await s.runs("yes 3");
  assert.equal(s.last().executor, "ai", "and it changes nothing for the step");
  s.cleanup();
});

test("a draft that came with the worker is version 0: better code has to beat it, and the owner can let it answer", async () => {
  const s = school(SORT.replace('"ai"', '"shadow"\nmodule = "steps/sort.mjs"'));
  writeFileSync(join(s.root, "genome", "thinker", "steps", "sort.mjs"), 'export default (ctx) => ({ output: { fit: ctx.input.text.includes("yes") ? "keep" : "drop" } });');
  await s.runs(...many(15));
  assert.equal((await examine(s.deps, "thinker", "sort", [FITS])).kept, false, "it is no better");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("yes 99");
  assert.deepEqual([s.last().executor, s.last().costUsd, s.last().learned], ["code", undefined, undefined]);
  s.cleanup();
});

test("how codable a step is, is counted since the last try, for the version in use, with the money that went on it", async () => {
  const s = school();
  await s.runs(...many(12));
  assert.deepEqual(standingOf(s.deps, "thinker", "sort"), { version: 0, runs: 12, usd: 1.2, examples: 12 });
  await examine(s.deps, "thinker", "sort", [FITS]);
  await s.runs(...many(4));
  const good = standingOf(s.deps, "thinker", "sort")!;
  assert.deepEqual([good.state, good.version, good.was, good.now, good.runs, good.usd, good.from, good.examples], ["trying", 1, 1, 1, 4, 0.4, 12, 16]);
  assert.equal(good.tried, learnedOf(s.root, "thinker", "sort")!.tried!.at);
  // the world has changed: the model decides otherwise about every second letter
  s.brain.call = async (c) => (s.brain.calls.push(c), { text: '{"fit":"drop"}', costUsd: 0.1 });
  await s.runs(...many(4));
  assert.deepEqual([standingOf(s.deps, "thinker", "sort")!.was, standingOf(s.deps, "thinker", "sort")!.now], [1, 0.75]);
  // a year of good runs does not hide ten bad ones
  await s.runs(...many(20, (i) => `no ${i}`), ...many(10, (i) => `yes ${i}`));
  assert.deepEqual([standingOf(s.deps, "thinker", "sort")!.was! > 0.9, standingOf(s.deps, "thinker", "sort")!.now], [true, 0]);
  s.cleanup();
});

test("the code is taken out of whatever the model wrapped it in, and what cannot run is named", () => {
  assert.equal(codeIn("Sure.\n=== file: sort.mjs ===\nexport default () => 1;\n=== end ===\nDone."), "export default () => 1;\n");
  assert.equal(codeIn("```js\nexport default () => 1;\n```"), "export default () => 1;\n");
  assert.equal(codeIn("export default () => 1;"), "export default () => 1;\n");
  // three of five answers of a real model came like this, and none of them ran (2026-12-23)
  assert.equal(codeIn("=== file: step.mjs ===\n```js\nexport default (q) => q.replace(/^```/, '');\n```\n=== end ==="), "export default (q) => q.replace(/^```/, '');\n");
  assert.equal(codeIn("const f = () => 1; export { f as default };"), "const f = () => 1; export { f as default };\n");
  assert.match(wrongWithCode('import fs from "node:fs"; export default () => 1;')!, /it runs alone/);
  assert.match(wrongWithCode("export default async () => (await import('x')).y;")!, /it runs alone/);
  assert.match(wrongWithCode(`export default () => ${JSON.stringify("x".repeat(70_000))};`)!, /60000 is the most/);
  assert.equal(wrongWithCode("export default (q) => q.important;"), undefined, "a word that only begins like it");
});

test("a word that stands in one letter only is somebody's; one in two letters, in the prompt or in none is a rule", () => {
  const letters = [{ text: "Anna pays 20005000 for a site in php" }, { text: "Boris wants a site in php" }];
  assert.deepEqual(wordsOfOne('const a = /anna|boris|site/; const b = "php"; const c = 20005000; const d = "laravel"; const e = "wants";', letters, "what does he want: wants"), ["20005000", "anna", "boris"]);
  // most rules know words that one letter happened to have, and forty of them would hide the one name
  const said = [{ text: "Need a crochet teacher in Ogre.\nMail a.berzins@example.lv\nBērziņš" }, { text: "Site in php" }];
  assert.deepEqual(wordsOfOne('/crochet|teacher|ogre|a.berzins@example.lv|berzins|need/', said), ["a.berzins@example.lv", "berzins", "need", "ogre"], "small letters are an ordinary word; at the beginning of a line nobody can tell");
});
