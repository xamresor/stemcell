// Each part of a learned function has a score of its own (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Proof, Ways, wayOf, wordsIn, type Way } from "../src/ways.js";

const SOURCE = `const sites = ["shop", "blog"];
export default ({ text }) => {
  if (text.includes("site")) return "keep";
  if (text.includes("cat")) return "drop";
  return { askModel: "?" };
};
`;
/** The way of a question that ran these pieces of the source. */
const went = (...pieces: string[]): Way => ({
  ran: pieces.flatMap((p) => {
    const at = SOURCE.indexOf(p);
    assert.ok(at >= 0, p);
    return [at, at + p.length];
  }),
});
const FIRST = 'const sites = ["shop", "blog"];\nexport default ({ text }) => {\n  if (text.includes("site"))';
const keep = went(FIRST, 'return "keep";');
const drop = went(FIRST, 'if (text.includes("cat")) return "drop";');

test("a part of the code may answer when it has been right before, and four times out of five", () => {
  const w = new Ways(SOURCE);
  assert.equal(w.open(keep, 0.8), "its code has not proved itself yet");
  w.add(keep, true);
  assert.equal(w.open(keep, 0.8), undefined);
  assert.equal(w.open(drop, 0.8), "line 4 of its code has not proved itself yet", "what it has in common with a proved one helps it nothing");
  w.add(keep, false);
  for (let i = 0; i < 2; i++) w.add(keep, true);
  assert.equal(w.open(keep, 0.8), "its code has not proved itself yet", "one mistake is made good by four right answers, and not by three");
  w.add(keep, true);
  assert.equal(w.open(keep, 0.8), undefined);
});

test("a mistake closes the way it was made on, and no other", () => {
  const w = new Ways(SOURCE);
  w.add(keep, true);
  w.add(drop, true);
  for (let i = 0; i < 9; i++) w.add(drop, false);
  assert.equal(w.open(keep, 0.8), undefined);
  assert.match(w.open(drop, 0.8)!, /line 4 /);
});

test("nothing is known of an answer that shows no way, and a piece without a word in it says nothing", () => {
  const w = new Ways(SOURCE);
  w.add(keep, true);
  assert.match(w.open({ ran: [] }, 0.8)!, /cannot be seen/);
  const brace = SOURCE.lastIndexOf("}");
  assert.equal(w.open({ ran: [...keep.ran, brace, brace + 2] }, 0.8), undefined);
});

test("an answer can be taken out of the count again: the exam judges each one by the others", () => {
  const w = new Ways(SOURCE);
  w.add(keep, true);
  w.add(keep, true, -1);
  assert.ok(w.open(keep, 0.8));
});

test("in code of somebody else every word is a way of its own, and the reason does not name it", () => {
  const theirs = `const spam = /casino|viagra/i; export default ({ text }) => spam.test(text) ? "drop" : text.includes("Zebra") ? "keep" : "drop";`;
  assert.deepEqual(wordsIn(theirs, 3), ["casino", "drop", "keep", "viagra", "zebra"]);
  const way = (text: string): Way => wayOf([0, theirs.length], { source: theirs, question: { text } });
  assert.deepEqual(way("A CASINO for zebras").words, ["casino", "zebra"]);
  assert.deepEqual(way("Zēbra").words, ["zebra"], "the code may take the marks off before it looks");
  assert.equal(wayOf([0, 9]).words, undefined, "our own code is not asked for its words");
  const w = new Ways(theirs);
  w.add(way("nothing"), true);
  assert.equal(w.open(way("nothing at all"), 0.8), undefined);
  const why = w.open(way("a zebra"), 0.8)!;
  assert.match(why, /knows a word of this question that has not proved itself yet/);
  assert.ok(!why.includes("zebra"));
  w.add(way("a zebra"), false);
  w.add(way("another zebra"), true);
  assert.ok(w.open(way("a zebra"), 0.8), "a trap that has snapped once stays shut");
});

test("the lines that nothing has proved yet are known, for whoever reads the code", () => {
  const w = new Ways(SOURCE);
  w.add(keep, true);
  assert.deepEqual(w.openLines(0.8), [4, 5]);
});

test("the score is kept beside the worker's answers, one version at a time, and begins with the answers there are", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ways-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "ways", "sort.json");
  let asked = 0;
  const proof = (version: number, question = "q", kept = [{ way: keep, right: true }]) => new Proof({ file, version, question, at: "2026-12-23T00:00:00.000Z", source: SOURCE, kept: async () => (asked++, kept) });
  assert.equal((await proof(1).ways()).open(keep, 0.8), undefined);
  assert.ok(existsSync(file));
  proof(1).add(drop, true);
  assert.equal((await proof(1).ways()).open(drop, 0.8), undefined, "what is learned later is added");
  assert.equal(asked, 1, "and the old answers are tried once");
  assert.ok((await proof(1, "another question").ways()).open(keep, 0.8), "yesterday's answers prove nothing about another question");
  assert.equal(asked, 1);
  await proof(2, "q", []).ways();
  assert.ok((await proof(2).ways()).open(keep, 0.8), "a new version proves itself anew");
});
