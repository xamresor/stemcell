// Code that this machine has learned from its model's answers (2026-12-23).
//
// What has to hold: the model's answer counts until somebody lets the code answer; the code is checked for ever after; and
// whatever goes wrong with it, the message gets the answer it would have got without it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PureAnswer, PurePort } from "@stem-cell/medium";
import { Quarantine, shouldSample } from "../src/canary.js";
import { DEFAULT_GOAL, DEFAULT_POLICY, goalOf } from "../src/config.js";
import { answerByCode, asAnswer, checksIn, codeFile, fingerprint, given, keepVersion, learnedOf, notLearnable, refusedFile, switchTo } from "../src/learned.js";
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
const NOW = { wayAt: 0.8, at: "2026-12-23T00:00:00.000Z" };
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
  keepVersion(s.root, "thinker", "sort", { source, question: letAsked(s), at: new Date(s.medium.clock.now()).toISOString(), from: 6, exam: { agreed: 0, differed: 0, unsure: 2, failed: 0 }, ...more });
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
  mkdirSync(join(s.root, "config"));
  writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 0 } } })); // only what it is asked for this reason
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

/** What it has no rule for is no order: right nine times in ten, and one day it throws an order away. */
const DROPS_THE_REST = 'export default ({ input }) => ({ fit: input.text.includes("shop") ? "keep" : "drop" });\n';
const DEAR = SORT.replace('equal = ["fit"]\n', 'equal = ["fit"]\ndear = ["keep"]\n');
const order = (text: string): string => JSON.stringify({ fit: /shop|bot/.test(text) ? "keep" : "drop" });
const curtains = (n: number): string[] => many(n, (i) => (i % 6 ? `curtains ${i}` : `a shop ${i}`));

test("where something must not get lost, code that has lost it does not answer, however often it was right", async () => {
  const marks = async (toml: string): Promise<{ checked: unknown; beside: boolean }> => {
    const s = school(toml, order);
    mkdirSync(join(s.root, "config"));
    writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
    await s.runs("a shop to begin with");
    keep(s, DROPS_THE_REST);
    await s.runs(...curtains(30));
    letAnswer(s.deps, "thinker", "sort", { state: "on" });
    await s.runs(...curtains(10));
    assert.equal(s.last().executor, "code");
    await s.runs("a bot, please", "curtains again");
    const { judged, matched, lost } = standingOf(s.deps, "thinker", "sort")!.checked;
    const beside = s.last().executor === "shadow";
    s.cleanup();
    return { checked: [judged - matched, lost], beside };
  };
  assert.deepEqual(await marks(SORT), { checked: [1, undefined], beside: false }, "one mistake in fifty is allowed, as long as nobody says what it was");
  assert.deepEqual(await marks(DEAR), { checked: [1, 1], beside: true }, "the bot was an order, and the first one is enough");
});

test("a check that finds an order thrown away gives it back: this time the model's answer counts, and it is paid once", async () => {
  const s = school(DEAR, order);
  mkdirSync(join(s.root, "config"));
  writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
  await s.runs("a shop to begin with");
  const kept = s.last().outputHash;
  keep(s, DROPS_THE_REST);
  await s.runs(...curtains(12));
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("curtains once more");
  assert.notEqual(s.last().outputHash, kept);
  await s.runs("a bot, please");
  assert.deepEqual([s.last().executor, s.last().lost, s.last().outputHash, s.last().costUsd], ["code", true, kept, 0.1]);
  s.cleanup();
});

test("an order that the code leaves to the model is not held against it", async () => {
  const bots = `export default ({ input }) => {
  if (input.text.includes("shop")) return went(1) && { fit: "keep" };
  if (input.text.includes("bot")) return went(2) && { fit: "drop" };
  return went(3) && { fit: "drop" };
};
`;
  const s = school(DEAR, order);
  await s.runs(...curtains(40), ...many(12, (i) => `a bot ${i}`));
  const { exam } = await examine(s.deps, "thinker", "sort", [bots]);
  assert.ok(exam!.unsure > 0, "the part that was wrong each time does not answer");
  assert.deepEqual([exam!.differed, exam!.lost], [0, undefined]);
  s.cleanup();
});

test("where something must not get lost, every third answer of the code is checked for good", async () => {
  assert.deepEqual([0.05, 0.5, 0].map((check) => checksIn(check, true)), [{ first: 3, later: 3 }, { first: 2, later: 2 }, { first: 0, later: 0 }]);
  const s = school(DEAR, order);
  setGoal(s, { goal: 90, sample: 4 });
  await s.runs("a shop to begin with");
  keep(s, DROPS_THE_REST);
  await s.runs(...curtains(12));
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs(...curtains(60));
  assert.equal(learnedOf(s.root, "thinker", "sort")!.settled, true);
  const late = s.medium.journal.read({ cell: "thinker", step: "sort" }).slice(-30);
  assert.deepEqual(late.filter((e) => e.canary).map((e) => e.runId), late.filter((e) => shouldSample(1 / 3, e.runId, "sort")).map((e) => e.runId));
  s.cleanup();
});

test("at its exam code that loses an order is behind code that knows less and loses none", async () => {
  const careful = 'export default ({ input }) => /curtains \\d*[02468]$/.test(input.text) ? { fit: "drop" } : input.text.includes("shop") ? { fit: "keep" } : { askModel: "it may be an order" };\n';
  const texts = [...many(120, (i) => (i % 12 ? `curtains ${i}` : `a shop ${i}`)), "a bot 1", "a bot 2", "a bot 3", "a bot 4", "a bot 5", "a bot 6"];
  const best = async (toml: string): Promise<unknown> => {
    const s = school(toml, order);
    setGoal(s, { goal: 90 });
    await s.runs(...texts);
    const kept = await examine(s.deps, "thinker", "sort", [DROPS_THE_REST, careful]);
    s.cleanup();
    return [kept.exam!.unsure > 0, kept.exam!.lost];
  };
  assert.deepEqual([await best(SORT), await best(DEAR)], [[false, undefined], [true, undefined]]);
});

test("which answer must not get lost is said to the writer, and it is no other question", async () => {
  assert.equal(fingerprint(stepOf(DEAR), { floor: 20 }, []), fingerprint(stepOf(SORT), { floor: 20 }, []));
  const s = school(DEAR, order);
  await s.runs(...many(12, (i) => (i % 4 ? `curtains ${i}` : `a shop ${i}`)));
  assert.match((await lessonFor(s.deps, "thinker", "sort")).decision, /"keep" must not get lost/);
  s.cleanup();
});

test("code from another machine is labelled low, whatever the letter was", async () => {
  const s = school();
  await s.runs("yes 1", "no 1");
  keep(s, FITS, { given: "ab12" });
  switchTo(s.root, "thinker", "sort", { state: "on", at: "2026-12-23T00:00:00.000Z", question: letAsked(s) });
  const said = await answerByCode(here, { version: 1, source: FITS, question: letAsked(s), given: "ab12" }, stepOf(), ctxIn(s, "yes 1"), NOW);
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

// Found 2026-12-24 on the code that Codex wrote for a live bot: sure of 155 listings and right about 152 of them. It said
// "not sure" where its writer thought it belongs, beside the listing, and each of these counted as a mistake: nought of 26.
test("code that is not sure of one record in a list is not sure of the question, and that is no mistake", async () => {
  const jsonl = parseManifest(thinker(ai("sort") + '[steps.compare]\nformat = "jsonl"\nkey = "id"\nequal = ["fit"]\n')).steps[0]!;
  const read = (said: unknown, s = jsonl) => asAnswer(s, { said, ran: [] });
  assert.deepEqual(read([{ id: 1, fit: "keep" }, { id: 2, askModel: "no rule names it" }, { id: 3, askModel: "two rules" }]), { askModel: "no rule names it" });
  assert.deepEqual(read([{ id: 1, askModel: "" }]), { askModel: "without a reason" });
  assert.deepEqual(read([{ id: 1, fit: "keep" }]), { output: { text: '{"id":1,"fit":"keep"}' } });
  assert.deepEqual(read({ rows: [{ askModel: "x" }] }), { output: { text: '{"rows":[{"askModel":"x"}]}' } }, "what lies deeper is the code's own");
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
  assert.deepEqual(await answerByCode(gone, code("x"), step, ctx, NOW), { askModel: "the jail does not stand here" });
  assert.deepEqual(await answerByCode(here, code("export default () => { throw new Error('oh') };"), step, ctx, NOW), { askModel: "its code broke on this one" });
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
  const weak = await examine(s.deps, "thinker", "sort", ['export default ({ input }) => input.text.includes("yes") ? { fit: "keep" } : { askModel: "?" };'], { by: "m-1" });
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
  assert.deepEqual([l.use, l.state, l.versions.length, l.versions[0]!.by, l.tried!.misses], [2, "on", 2, "m-1", 2], "the tries are written down and change nothing");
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
  const long = `${"a word of the pattern | ".repeat(12)}Unterminated group`;
  assert.match(await none(`export default () => { throw new Error(${JSON.stringify(long)}); };`), /Unterminated group\), so nothing was kept$/, "what is wrong stands at the end of a long reason");
  assert.match(await none('export default () => ({ fit: "?" });'), /^the new code gave 0 of \d answers \(not sure in \d\) at the exam, so nothing was kept$/, "what is wrong every time proves no way, so it would only ask the model");
  assert.match(await none('export default () => ({ askModel: "?" });'), /^the new code gave 0 of \d answers \(not sure in \d\) at the exam, so nothing was kept$/);
  s.cleanup();
});

test("a try that found nothing to learn is written down as well, so that nobody asks again after every run", async () => {
  const s = school();
  await s.runs("yes 1", "no 2");
  assert.equal((await examine(s.deps, "thinker", "sort", [])).kept, false);
  const { said, ...tried } = learnedOf(s.root, "thinker", "sort")!.tried!;
  assert.deepEqual(tried, { at: new Date(s.medium.clock.now()).toISOString(), question: letAsked(s) }, "nobody has written anything, so nothing has failed");
  assert.match(said, /has 2 kept answer\(s\), and that is too few/);
  await s.runs("yes 3");
  assert.equal(s.last().executor, "ai", "and it changes nothing for the step");
  s.cleanup();
});

test("what a draft has shown is as good as before when somebody has tried to write a better one", async () => {
  const s = school(SORT.replace('"ai"', '"shadow"\nmodule = "steps/sort.mjs"'));
  writeFileSync(join(s.root, "genome", "thinker", "steps", "sort.mjs"), 'export default (ctx) => ({ output: { fit: ctx.input.text.includes("yes") ? "keep" : "drop" } });');
  await s.runs(...many(15));
  assert.deepEqual(shown(s), { judged: 15, matched: 15 });
  await examine(s.deps, "thinker", "sort", ["export default () => nowhere.at.all;"]);
  await s.runs("yes 16");
  assert.deepEqual([shown(s), standing(s).misses], [{ judged: 16, matched: 16 }, 1]);
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  assert.deepEqual(shown(s), { judged: 16, matched: 16 }, "nor does being let on");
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

// Found 2026-12-24 on the answers of a live bot. Its draft is never unsure and was right in 21 of 26, so it can never reach
// 95%. It kept out code that was right in 8 of 9 and left the others to the model; and a draft is not written on.
test("a draft that misses the goal keeps its place only until code comes that is right more often", async () => {
  const s = school(SORT.replace('"ai"', '"shadow"\nmodule = "steps/sort.mjs"'));
  writeFileSync(join(s.root, "genome", "thinker", "steps", "sort.mjs"), 'export default (ctx) => ({ output: { fit: ctx.input.text.includes("no") ? "drop" : "keep" } });');
  const exam = ["yes hmm", "hmm", "hmm", "hmm", "yes", "yes", "yes"];
  await s.runs(...many(40, (i) => `letter ${i} ${isForExam({ runId: `m${i + 1}` }) ? (exam.shift() ?? "no") : ["yes", "no", "hmm", "no"][i % 4]}`));
  const wild = await examine(s.deps, "thinker", "sort", ["export default () => ({ fit: 'keep' });"]);
  assert.equal(wild.kept, false, "this one is wrong more often than the draft");
  const careful = 'export default ({ input }) => input.text.includes("hmm") ? { fit: "drop" } : input.text.includes("yes") ? { fit: "keep" } : { askModel: "?" };';
  const k = await examine(s.deps, "thinker", "sort", [careful]);
  assert.deepEqual([k.exam!.agreed, k.exam!.differed, k.before!.differed, k.before!.unsure], [6, 1, 3, 0]);
  assert.ok(k.before!.agreed - k.before!.differed > k.exam!.agreed - k.exam!.differed, "the draft settles more");
  assert.equal(k.kept, true);
  s.cleanup();
});

test("how codable a step is now, and was at the last try; the model's answers since then, and what one of them costs", async () => {
  const s = school();
  await s.runs(...many(12));
  assert.deepEqual(standing(s), { version: 0, runs: 12, usd: 1.2, usdEach: 0.1, examples: 12, goal: DEFAULT_GOAL, checked: { judged: 0, matched: 0 } });
  await examine(s.deps, "thinker", "sort", [FITS]);
  assert.deepEqual([standing(s).runs, standing(s).usd, standing(s).usdEach], [0, 0, 0.1], "what an answer costs is known right after a try as well");
  await s.runs(...many(4));
  const good = standing(s);
  assert.deepEqual([good.state, good.version, good.now, good.nowOf, good.was, good.runs, good.usd, good.examples], ["trying", 1, 1, 4, undefined, 4, 0.4, 16]);
  assert.equal(good.tried, learnedOf(s.root, "thinker", "sort")!.tried!.at);
  // the world has changed: the model decides otherwise about every second letter
  s.brain.call = async (c) => (s.brain.calls.push(c), { text: '{"fit":"drop"}', costUsd: 0.1 });
  await s.runs(...many(4));
  assert.equal(standing(s).now, 0.75);
  await examine(s.deps, "thinker", "sort", ["export default () => nowhere.at.all;"]);
  await s.runs("no one");
  const refused = standing(s);
  assert.deepEqual([refused.runs, refused.was, refused.wasOf, refused.now, refused.nowOf], [1, 0.75, 8, 0.7778, 9], "a try that brought nothing changes nothing about the code");
  await s.runs(...many(60, (i) => `yes ${i}`));
  const late = standing(s);
  assert.deepEqual([late.was, late.now, late.nowOf, late.covered], [0.75, 0, 50, undefined], "how it does now is what it did in its last fifty runs, and a year of good ones does not hide them");
  s.cleanup();
});

test("a run that the code has answered alone brings the next try no nearer: there is nothing in it to learn from", async () => {
  const s = school();
  mkdirSync(join(s.root, "config"));
  const check = (share: number) => writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: share } } }));
  check(0);
  await s.runs("yes to begin with");
  keep(s, 'export default ({ input }) => (input.text.includes("yes") ? { fit: "keep" } : { askModel: "no rule" });');
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("yes 1", "yes 2", "yes 3", "no 4");
  assert.deepEqual([standing(s).runs, standing(s).usd, standing(s).now], [1, 0.1, 0.75], "the one that it was not sure of");
  check(1);
  await s.runs("yes 5", "yes 6");
  assert.equal(standing(s).runs, 3, "and the two that were checked");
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

// The goal (2026-12-23, the owner's word): of its last fifty answers 95 in a hundred have to be the model's as well, and
// whoever wants another number says so for one worker or for all of them.
const setGoal = (s: School, learned: object | undefined, cell = "thinker"): void => {
  mkdirSync(join(s.root, "out", "config", "cells"), { recursive: true });
  writeFileSync(cell ? join(s.root, "out", "config", "cells", `${cell}.json`) : join(s.root, "out", "config", "organism.json"), JSON.stringify({ learned }));
};

test("95 of the last 50, and a try after every 20 answers until five in a row have brought nothing; the owner says otherwise for all workers or for one, and a worker cannot say it for itself", () => {
  const s = school();
  const shipped = { goal: 95, sample: 50, every: 20, tries: 5 };
  assert.deepEqual(goalOf(s.root, s.root, "thinker"), shipped);
  s.write("thinker", thinker(SORT), {}, { floor: 20, learned: { goal: 50, sample: 1 } });
  assert.deepEqual(goalOf(s.root, s.root, "thinker"), shipped, "its author's file is no word of the owner");
  setGoal(s, { every: 10, tries: 3 });
  assert.deepEqual(goalOf(s.root, s.root, "thinker"), { ...shipped, every: 10, tries: 3 }, "how often it is tried says nothing about how good is good enough");
  setGoal(s, { sample: 30 }, "");
  setGoal(s, undefined);
  assert.deepEqual(goalOf(s.root, s.root, "thinker"), { ...shipped, sample: 30, own: true });
  setGoal(s, { goal: 100 });
  assert.deepEqual(goalOf(s.root, s.root, "thinker"), { ...shipped, goal: 100, sample: 30, own: true });
  assert.deepEqual(goalOf(s.root, s.root, "another"), { ...shipped, sample: 30, own: true });
  for (const [learned, said] of [[{ goal: 0.95 }, /thinker\.json: learned\.goal is a percentage from 50 to 100, for example 95, and not 0\.95/], [{ goal: "95" }, /not "95"/], [{ sample: 0 }, /learned\.sample is a number of answers from 1 to 1000, and not 0/], [{ every: 0 }, /learned\.every is a number of answers from 1 to 1000, and not 0/], [{ tries: 2.5 }, /learned\.tries is a number of tries from 1 to 1000, and not 2\.5/]] as const) {
    setGoal(s, learned);
    assert.throws(() => goalOf(s.root, s.root, "thinker"), said);
    assert.deepEqual(standingOf(s.deps, "thinker", "sort")!.goal, shipped, "a page about all the workers still opens");
  }
  s.cleanup();
});

const standing = (s: School) => standingOf(s.deps, "thinker", "sort")!;
/** What the code has shown so far, without the time since when. */
const shown = (s: School): object => (({ since: _, ...rest }) => rest)(standing(s).checked);

/** A model that means "no" by a "yes" of today: there, the rule FITS is wrong. */
const turns = (t: string): string => (t.includes("now") ? '{"fit":"drop"}' : say(t));

test("what the code has shown is counted over the sample, for the version in use, however seldom it is sure", async () => {
  const s = school(SORT, turns);
  await s.runs("yes to begin with");
  keep(s, 'export default ({ input }) => (input.text.includes("yes") ? { fit: "keep" } : { askModel: "no rule" });');
  setGoal(s, { goal: 90, sample: 10 });
  await s.runs(...many(9, (i) => `yes ${i}`), ...many(90, (i) => `no ${i}`));
  assert.deepEqual(shown(s), { judged: 9, matched: 9, unsure: 90 }, "nine answers in a hundred runs are nine answers");
  await s.runs("yes now", ...many(3, (i) => `yes again ${i}`));
  assert.deepEqual(shown(s), { judged: 10, matched: 9, unsure: 90 }, "the last ten of them");
  keep(s, FITS);
  assert.deepEqual(shown(s), { judged: 0, matched: 0 }, "another version has shown nothing yet");
  s.cleanup();
});

test("the answers of its exam count for the goal, for its writer had not seen them: the wrong ones first, until there are runs enough", async () => {
  const s = school(SORT, turns);
  setGoal(s, { goal: 90, sample: 10 });
  await s.runs("yes to begin with");
  keep(s, FITS, { exam: { agreed: 6, differed: 1, unsure: 4, failed: 2 } });
  assert.deepEqual(shown(s), { judged: 7, matched: 6, exam: 7 }, "where it was not sure, or broke, the model would have been asked");
  const after = async (n: number) => (await s.runs(...many(n, (i) => `yes ${i}`)), shown(s));
  assert.deepEqual(await after(5), { judged: 10, matched: 9, exam: 5 });
  assert.deepEqual(await after(4), { judged: 10, matched: 9, exam: 1 }, "the mistake is the last one to go");
  assert.deepEqual(await after(1), { judged: 10, matched: 10 });
  s.cleanup();
});

test("the exam speaks for the code while everything is as it was: not after another question, a lost place, or when its owner has said go on", async () => {
  const learnt = async (): Promise<School> => {
    const s = school(SORT, turns);
    mkdirSync(join(s.root, "config"));
    writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
    await s.runs("yes to begin with");
    keep(s, FITS, { exam: { agreed: 9, differed: 0, unsure: 0, failed: 0 } });
    await s.runs("yes 1");
    assert.deepEqual(shown(s), { judged: 10, matched: 10, exam: 9 });
    return s;
  };
  const [asked, lost, told, on] = [await learnt(), await learnt(), await learnt(), await learnt()];
  asked.write("thinker", thinker(SORT), {}, { floor: 30 });
  assert.deepEqual(shown(asked), { judged: 0, matched: 0 }, "nobody has answered that question yet");
  await asked.runs("yes 2", "yes 3");
  assert.deepEqual(shown(asked), { judged: 1, matched: 1, unsure: 1 });

  letAnswer(lost.deps, "thinker", "sort", { state: "on" });
  await lost.runs(...many(12, (i) => `yes ${i}`), "yes now 1", "yes now 2");
  assert.deepEqual([standing(lost).back, shown(lost)], ["differs", { judged: 1, matched: 0 }]);

  letAnswer(told.deps, "thinker", "sort", { state: "trying" });
  await told.runs("yes 2");
  assert.deepEqual(shown(told), { judged: 1, matched: 1 });

  letAnswer(on.deps, "thinker", "sort", { state: "on" });
  await on.runs("yes 2");
  assert.deepEqual(shown(on), { judged: 11, matched: 11, exam: 9 }, "being let on changes nothing about it");
  for (const s of [asked, lost, told, on]) s.cleanup();
});

test("who asks for a hundred of a hundred allows no mistake: the first one puts the code beside the model again", async () => {
  const s = school(SORT, turns);
  mkdirSync(join(s.root, "config"));
  writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
  setGoal(s, { goal: 100 });
  await s.runs("yes to begin with");
  keep(s, FITS);
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("yes 1", "yes now 2");
  assert.equal(s.quarantine.has("thinker", "sort"), true);
  s.cleanup();
});

test("how many mistakes cost it its place is the goal as well: two in twelve are too many at 95, and not at 80", async () => {
  const lost = async (goal: number): Promise<boolean> => {
    const s = school(SORT, turns);
    mkdirSync(join(s.root, "config"));
    writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
    setGoal(s, { goal });
    await s.runs("yes to begin with");
    keep(s, FITS);
    letAnswer(s.deps, "thinker", "sort", { state: "on" });
    await s.runs(...many(10, (i) => `yes ${i}`), "yes now 1", "yes now 2");
    const had = s.quarantine.has("thinker", "sort");
    s.cleanup();
    return had;
  };
  assert.deepEqual([await lost(95), await lost(80)], [true, false]);
});

test("code that was just let on is looked at every third time, until the goal has been borne out once more; then one time in twenty", async () => {
  const s = school();
  setGoal(s, { goal: 90, sample: 4 });
  await s.runs("yes to begin with");
  keep(s, FITS);
  await s.runs("yes 1", "yes 2");
  const seen = async (n: number) => {
    letAnswer(s.deps, "thinker", "sort", { state: "on" });
    const from = s.medium.journal.read({ cell: "thinker", step: "sort" }).length;
    await s.runs(...many(n, (i) => `yes ${i}`));
    const runs = s.medium.journal.read({ cell: "thinker", step: "sort" }).slice(from);
    assert.ok(runs.every((e) => e.executor === "code"));
    const often = (rate: number, some: typeof runs) => some.filter((e) => shouldSample(rate, e.runId, "sort")).map((e) => e.runId);
    const fourth = runs.findIndex((e) => e.runId === often(1 / 3, runs)[3]);
    return { checked: runs.filter((e) => e.canary).map((e) => e.runId), due: [...often(1 / 3, runs.slice(0, fourth + 1)), ...often(0.05, runs.slice(fourth + 1))], later: runs.length - fourth };
  };
  for (const _ of ["let on", "let on again: from the beginning"]) {
    const { checked, due, later } = await seen(60);
    assert.deepEqual(checked, due);
    assert.ok(checked.length < 12 && later > 30, `${checked.length} checks, ${later} runs after the fourth`);
  }
  assert.equal(learnedOf(s.root, "thinker", "sort")!.settled, true);
  s.cleanup();
});

test("who wants no checks at all gets none, at the beginning neither", async () => {
  assert.deepEqual([0.05, 0.5, 0].map((check) => checksIn(check)), [{ first: 3, later: 20 }, { first: 2, later: 2 }, { first: 0, later: 0 }]);
  const s = school();
  mkdirSync(join(s.root, "config"));
  writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 0 } } }));
  await s.runs("yes to begin with");
  keep(s, FITS);
  await s.runs("yes 1", "yes 2");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  const asked = s.brain.calls.length;
  await s.runs(...many(12, (i) => `yes ${i}`));
  assert.equal(s.brain.calls.length, asked);
  s.cleanup();
});

test("a higher goal is a new promise: the code that was let on for less is checked again until it has kept it", async () => {
  const s = school();
  await s.runs("yes to begin with");
  keep(s, FITS);
  await s.runs("yes 1", "yes 2");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("yes 3");
  assert.equal(s.last().executor, "code");
  setGoal(s, { goal: 90 });
  await s.runs("yes 4");
  assert.deepEqual([s.last().executor, standing(s).back], ["code", undefined], "a lower one changes nothing");
  setGoal(s, { goal: 100, sample: 4 });
  await s.runs("yes 5", "yes 6");
  assert.deepEqual([s.last().executor, standing(s).state, standing(s).back], ["shadow", "on", "goal"]);
  assert.deepEqual(shown(s), { judged: 4, matched: 4 }, "what it had shown before it was let on is as good as it was");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("yes 7");
  assert.deepEqual([s.last().executor, standing(s).back], ["code", undefined]);
  setGoal(s, { goal: 100, sample: 40 });
  assert.equal(standing(s).back, "goal", "forty answers are more than four");
  s.cleanup();
});

test("a changed question puts the code beside the model, everybody can see it, and only answers to the new one count", async () => {
  const s = school();
  await s.runs("yes to begin with");
  keep(s, FITS);
  await s.runs("yes 1", "yes 2");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("yes 3");
  s.write("thinker", thinker(SORT), {}, { floor: 30 });
  await s.runs("yes 4", "yes 5", "yes 6");
  assert.deepEqual([s.last().executor, standing(s).back, shown(s)], ["shadow", "question", { judged: 2, matched: 2, unsure: 1 }], "the first of them had to prove its way again");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs("yes 7");
  assert.deepEqual([s.last().executor, standing(s).back], ["code", undefined]);
  s.cleanup();
});

test("code that has lost its place begins to count anew, so that yesterday's right answers do not bring it back", async () => {
  const s = school(SORT, turns);
  mkdirSync(join(s.root, "config"));
  writeFileSync(join(s.root, "config", "organism.json"), JSON.stringify({ policy: { codability: { check: 1 } } }));
  await s.runs("yes to begin with");
  keep(s, FITS);
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  await s.runs(...many(12, (i) => `yes ${i}`), "yes now 1", "yes now 2");
  assert.equal(s.quarantine.has("thinker", "sort"), true);
  await s.runs(...many(8, (i) => `yes later ${i}`));
  assert.deepEqual([standing(s).back, shown(s)], ["differs", { judged: 9, matched: 8 }], "the mistake that cost it its place and what came after it, and not the twelve right answers of before");
  letAnswer(s.deps, "thinker", "sort", { state: "on" });
  assert.deepEqual(shown(s), { judged: 9, matched: 8 }, "nor when it has its place again");
  s.cleanup();
});

test("a step is covered when its code gives as many of the model's answers as the goal asks for", async () => {
  const s = school(SORT, turns);
  await s.runs("yes to begin with");
  keep(s, FITS);
  await s.runs(...many(2));
  assert.equal(standing(s).covered, undefined, "two answers say nothing yet");
  await s.runs(...many(17), "yes now");
  assert.deepEqual([standing(s).now, standing(s).covered], [0.95, true]);
  setGoal(s, { goal: 100 });
  assert.equal(standing(s).covered, undefined);
  s.cleanup();
});

test("a try that brought nothing is counted for the question it was about, and code that is kept makes that good", async () => {
  const s = school();
  await s.runs(...many(15));
  const misses = (): number | undefined => standing(s).misses;
  await examine(s.deps, "thinker", "sort", ["export default () => nowhere.at.all;"]);
  await examine(s.deps, "thinker", "sort", ["no code at all"]);
  assert.equal(misses(), 2);
  setGoal(s, { tries: 2 });
  assert.equal(standing(s).givenUp, true, "as many as its owner allows");
  setGoal(s, { tries: 3 });
  assert.equal(standing(s).givenUp, undefined, "who allows one more takes the mark away");
  s.write("thinker", thinker(SORT), {}, { floor: 30 });
  assert.equal(misses(), undefined, "the model is asked something else now, and nobody has tried that yet");
  await examine(s.deps, "thinker", "sort", ["export default () => nowhere.at.all;"]);
  assert.equal(misses(), 1);
  await examine(s.deps, "thinker", "sort", [FITS]);
  assert.equal(misses(), undefined);
  s.cleanup();
});

test("at the exam the goal of this worker counts: code that knows more and errs once is better at 80, and not at a hundred", async () => {
  // ten letters of the exam: the bold one gives nine of them and is wrong in one, the shy one gives five
  const wrong = many(40, (i) => `odd ${i}`).findIndex((_, i) => isForExam({ runId: `m${i + 1}` }));
  const bold = 'export default ({ input }) => ({ fit: /yes|odd/.test(input.text) ? "keep" : "drop" });';
  const shy = 'export default ({ input }) => (input.text.includes("yes") ? { fit: "keep" } : { askModel: "no rule" });';
  const better = async (goal: number): Promise<boolean> => {
    const s = school(SORT.replace(COMPARE, `cases = 200\n${COMPARE}`), (t) => (t.startsWith("odd") ? '{"fit":"drop"}' : say(t)));
    await s.runs(...many(40, (i) => (i === wrong ? `odd ${i}` : `${i % 2 ? "yes" : "no"} ${i}`)));
    setGoal(s, { goal });
    assert.equal((await examine(s.deps, "thinker", "sort", [shy])).kept, true);
    const { kept } = await examine(s.deps, "thinker", "sort", [bold]);
    s.cleanup();
    return kept;
  };
  assert.deepEqual([await better(80), await better(100)], [true, false]);
});

test("a try has brought something when the code settles five letters in a hundred more; for one more it is no use to begin anew", async () => {
  const s = school(SORT.replace(COMPARE, `cases = 200\n${COMPARE}`));
  await s.runs(...many(90));
  const [forExam, seen] = [true, false].map((want) => many(90).flatMap((t, i) => (t.includes("no") && isForExam({ runId: `m${i + 1}` }) === want ? [t] : [])));
  /** gives every yes, and of the others so many of the exam, on a way that answers outside of it have proved */
  const knows = (n: number) => {
    const list = JSON.stringify([...forExam!.slice(0, n), ...seen!.slice(0, 5)]);
    return `export default ({ input }) => {\n  if (input.text.includes("yes")) return { fit: "keep" };\n  if (${list}.includes(input.text)) return { fit: "drop" };\n  return { askModel: "no rule" };\n};`;
  };
  assert.equal((await examine(s.deps, "thinker", "sort", [knows(0)])).kept, true);
  const one = await examine(s.deps, "thinker", "sort", [knows(1)]);
  assert.deepEqual([one.kept, one.exam!.agreed - one.before!.agreed, standing(s).misses], [false, 1, 1]);
  assert.ok(100 / (one.exam!.agreed + one.exam!.unsure) < 5, "one letter is less than five in a hundred here");
  const two = await examine(s.deps, "thinker", "sort", [knows(2)]);
  assert.deepEqual([two.kept, standing(s).misses], [true, undefined]);
  s.cleanup();
});

test("where every answer is a text of its own, nobody pays for code, and the look counts as a try all the same", async () => {
  const s = school(ai("sort", "Is this a fit? {{input.text}} The floor is {{config.floor?}}."));
  await s.runs(...many(12));
  const said = await examine(s.deps, "thinker", "sort", []);
  assert.match(said.said, /gives a new text almost every time/);
  assert.equal(standing(s).misses, 1);
  s.cleanup();
});

test("code that went back to its writer once is one try, and not two", async () => {
  const s = school();
  await s.runs(...many(15));
  const broken = ["export default () => nowhere.at.all;"];
  await examine(s.deps, "thinker", "sort", broken);
  await examine(s.deps, "thinker", "sort", broken, { again: true });
  assert.equal(standing(s).misses, 1);
  s.cleanup();
});
