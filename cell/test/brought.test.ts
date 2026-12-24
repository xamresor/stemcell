// The answers that a model has given before this program was there, brought in a file by the owner (2026-12-24).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { bringAnswers } from "../src/brought.js";
import { CaseStore, casesOf } from "../src/cases.js";
import { ai, organism, thinker } from "./fixture.js";

const SORT = `${ai("sort", "Is this a fit? {{input.text}} From {{input.from?}}. The floor is {{config.floor}}.")}cases = 5\n[steps.compare]\nformat = "json"\nequal = ["fit"]\n`;
const line = (o: unknown): string => JSON.stringify(o);

const setUp = () => {
  const o = organism(100);
  o.write("thinker", thinker(SORT), {}, { floor: 20 });
  const out = join(o.root, "out", "cells", "thinker");
  mkdirSync(out, { recursive: true });
  return { ...o, out, bring: (...lines: string[]) => bringAnswers({ orgRoot: o.root, instanceRoot: o.root, now: () => o.medium.clock.now() }, "thinker", "sort", lines.join("\n")) };
};

test("old answers of a model are examples like the ones that it gives here, the oldest first", () => {
  const o = setUp();
  const said = o.bring(
    `\uFEFF${line({ at: "2026-11-04T10:00:00Z", input: { text: "second" }, answer: { fit: "drop" }, provider: "maker" })}\r`,
    line({ at: "2026-11-03T10:00:00Z", input: { text: "first", from: "Anna" }, answer: '{"fit": "keep", "why": "it is"}', runId: "r1" }),
    "",
  );
  assert.deepEqual(said, { kept: 2, known: 0, over: 0, useless: [] });
  const [first, second] = casesOf(o.out, "sort");
  assert.deepEqual([first!.input, first!.state, first!.output, first!.at, first!.runId, first!.provider], [{ text: "first", from: "Anna" }, {}, { text: '{"fit": "keep", "why": "it is"}' }, "2026-11-03T10:00:00.000Z", "r1", undefined]);
  assert.deepEqual([second!.output, second!.provider], [{ text: '{"fit":"drop"}' }, "maker"]);
  o.cleanup();
});

test("they stay for a month from the day they came, though they are older", () => {
  const o = setUp();
  o.bring(line({ at: "2020-01-01T00:00:00Z", input: { text: "old" }, answer: { fit: "drop" } }));
  const store = new CaseStore(o.out, o.medium.clock);
  store.forgetOld();
  assert.equal(casesOf(o.out, "sort").length, 1);
  o.medium.clock.advance(31 * 24 * 60 * 60 * 1000);
  store.forgetOld();
  assert.equal(casesOf(o.out, "sort").length, 0);
  o.cleanup();
});

test("the same file brings nothing twice, and a question that was asked twice is there twice", () => {
  const o = setUp();
  const twice = line({ input: { text: "where is my order" }, answer: { fit: "keep" } });
  assert.deepEqual(o.bring(twice, twice), { kept: 2, known: 0, over: 0, useless: [] });
  assert.deepEqual(o.bring(twice, twice, line({ input: { text: "new" }, answer: { fit: "drop" } })), { kept: 1, known: 2, over: 0, useless: [] });
  o.cleanup();
});

test("the newest find room, and none of the answers that were given here goes for them", () => {
  const o = setUp();
  const many = Array.from({ length: 9 }, (_, i) => line({ at: `2026-11-0${i + 1}T00:00:00Z`, input: { text: `letter ${i + 1}` }, answer: { fit: "drop" } }));
  assert.deepEqual(o.bring(line({ input: { text: "from here" }, answer: { fit: "keep" }, runId: "mine" })), { kept: 1, known: 0, over: 0, useless: [] });
  o.medium.clock.advance(1000);
  assert.deepEqual(o.bring(...many), { kept: 4, known: 0, over: 5, useless: [] });
  assert.deepEqual(casesOf(o.out, "sort").map((c) => c.input.text), ["from here", "letter 6", "letter 7", "letter 8", "letter 9"]);
  o.cleanup();
});

test("a line that is no use is named with its number, and the others come all the same", () => {
  const o = setUp();
  const said = o.bring(
    "not json",
    line({ input: { text: "fine" }, answer: { fit: "keep" } }),
    line({ input: { words: "wrong name" }, answer: { fit: "keep" } }),
    line({ input: { text: "no answer" } }),
    line({ input: { text: "no decision" }, answer: "I would keep it" }),
    line([1]),
  );
  assert.deepEqual([said.kept, said.useless], [
    1,
    [
      { line: 1, why: "it is no JSON object" },
      { line: 3, why: "it has no input.text, and the model is asked about that" },
      { line: 4, why: "it has no answer" },
      { line: 5, why: "its answer says nothing about fit" },
      { line: 6, why: "it is no JSON object" },
    ],
  ]);
  o.cleanup();
});

test("a step that can never become code takes none", () => {
  const o = organism(100);
  o.write("thinker", thinker(`${ai("sort", "Is this a fit? {{input.text}}")}cases = 0\n`), {});
  assert.throws(() => bringAnswers({ orgRoot: o.root, instanceRoot: o.root, now: Date.now }, "thinker", "sort", "{}"), /thinker\/sort cannot become code: none of its answers are kept/);
  o.cleanup();
});
