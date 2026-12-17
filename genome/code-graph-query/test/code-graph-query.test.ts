// The question half of the cartographer. Two things are worth defending here and they are both about
// what a question is allowed to be: a symbol name arriving from a page is DATA, and a bad question is a
// bad question rather than a broken cell.
//
// The argv tests came over from code-graph unchanged in the cut of 2026-08-02 — they encode the rule
// that nothing from a page is ever interpretable as a command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { argvFor } from "../steps/query.js";
import { renderAnswer } from "../steps/draw.js";

test("query: argv is built as argv (never a shell string); path needs two symbols", () => {
  assert.deepEqual(argvFor("explain", "/g.json", "EventLog"), ["explain", "EventLog", "--graph", "/g.json"]);
  assert.deepEqual(argvFor("affected", "/g.json", "runSteps"), ["affected", "runSteps", "--graph", "/g.json"]);
  assert.deepEqual(argvFor("path", "/g.json", "A", "B"), ["path", "A", "B", "--graph", "/g.json"]);
  assert.equal(argvFor("path", "/g.json", "A"), null, "path without a second symbol is rejected");
  assert.equal(argvFor("explain", "/g.json", ""), null, "explain without a symbol is rejected");
  // an injection-y symbol stays a single argv token — it goes to execFile, never through a shell
  const argv = argvFor("explain", "/g.json", "; rm -rf /")!;
  assert.equal(argv[1], "; rm -rf /");
});

test("honesty: the answer page is read-only and never uses innerHTML", () => {
  const html = renderAnswer({ kind: "explain", a: "runSteps", answer: "runSteps → deliver", ok: true, idle: false });
  assert.ok(!/\.innerHTML\s*=/.test(html), "an answer contains somebody's symbol names: data, never markup");
  assert.match(html, /textContent/);
});

test("nobody asked anything, and that is a page rather than an error", () => {
  const html = renderAnswer({ a: "", answer: "", ok: true, idle: true });
  assert.match(html, /"idle":true/);
  assert.match(html, /задайте вопрос/);
});

// The reason for the cut: this half must not carry the map's cost. If it ever grew a link back into
// code-graph's parse, a question would start paying for 6 MB it does not read.
test("the answer page links BACK to the map and does not draw one", () => {
  const html = renderAnswer({ kind: "query", a: "who calls runSteps", answer: "…", ok: true, idle: false });
  assert.match(html, /href="\/cell\/code-graph\/"/, "one door, so the address is the ordinary /cell/<name>/ one");
  assert.ok(!html.includes("nodeCount"), "no overview here: parsing the graph is the other cell's job");
});

test("a failed query is reported as a failed QUESTION, and the page says so", () => {
  const html = renderAnswer({ kind: "path", a: "A", answer: "bad query: kind=path needs two symbols", ok: false, idle: false });
  assert.match(html, /"ok":false/);
  assert.match(html, /asked\.className = "asked bad"/);
});
