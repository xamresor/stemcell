// compare — "did the code path reach the same DECISION as the model?", field by field.
//
// Why (2026-12-17). The shadow window compared whole outputs by hash. A model step returns raw text, and
// that text carries free wording ("why": one sentence), so a code path could agree on every verdict and
// still never match: the window that licenses ai → code could not fill for any real step. trevhud/rote
// compares field by field and lets wording differ (its proof.py); this is that idea in our shape. A step
// names the fields that ARE the decision, and only those are compared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareOutputs, type CompareSpec } from "../src/compare.js";

const spec: CompareSpec = { format: "jsonl", key: "id", equal: ["fit"] };
const ai = { text: '{"id":"a","fit":"keep","why":"Laravel API work, remote"}\n{"id":"b","fit":"drop","why":"on site in Liepaja"}' };

test("the same decisions in other words are a match", () => {
  const code = [{ id: "a", fit: "keep", why: "rule: laravel" }, { id: "b", fit: "drop", why: "rule: on site" }];
  const r = compareOutputs(spec, ai, code);
  assert.equal(r.matched, true);
  assert.equal(r.compared, 2);
  assert.deepEqual(r.differing, []);
});

test("one different decision is a mismatch, and it is named", () => {
  const code = [{ id: "a", fit: "keep" }, { id: "b", fit: "keep" }];
  const r = compareOutputs(spec, ai, code);
  assert.equal(r.matched, false);
  assert.deepEqual(r.differing, ["b.fit"]);
});

test("a record one side lacks is a difference, never a silent pass", () => {
  const r = compareOutputs(spec, ai, [{ id: "a", fit: "keep" }]);
  assert.equal(r.matched, false);
  assert.deepEqual(r.differing, ["b (missing in code)"]);
  const extra = compareOutputs(spec, ai, [{ id: "a", fit: "keep" }, { id: "b", fit: "drop" }, { id: "c", fit: "keep" }]);
  assert.deepEqual(extra.differing, ["c (missing in ai)"]);
});

test("nothing compared is not a verdict: no records means not judged", () => {
  const r = compareOutputs(spec, { text: "" }, []);
  assert.equal(r.matched, undefined, "insufficient evidence is unknown, not yes");
  assert.equal(r.compared, 0);
});

test("case, spaces and cents do not make a difference; a markdown fence around the answer is read through", () => {
  const s: CompareSpec = { format: "json", equal: ["fit", "price.from"] };
  const fenced = { text: '```json\n{"fit":" Keep ","price":{"from":149.999}}\n```' };
  assert.equal(compareOutputs(s, fenced, { fit: "keep", price: { from: 150 } }).matched, true);
  assert.equal(compareOutputs(s, fenced, { fit: "keep", price: { from: 151 } }).matched, false);
});

test("without a key, records are compared in order, and a different count is a difference", () => {
  const s: CompareSpec = { format: "jsonl", equal: ["fit"] };
  assert.equal(compareOutputs(s, { text: '{"fit":"keep"}\n{"fit":"drop"}' }, { text: '{"fit":"keep"}\n{"fit":"drop"}' }).matched, true);
  assert.equal(compareOutputs(s, { text: '{"fit":"keep"}\n{"fit":"drop"}' }, [{ fit: "keep" }]).matched, false);
});

test("a line that is not JSON is the model's noise: it is skipped, and what parses is still compared", () => {
  const noisy = { text: 'Here are the verdicts:\n{"id":"a","fit":"keep"}' };
  const r = compareOutputs(spec, noisy, [{ id: "a", fit: "keep" }]);
  assert.equal(r.matched, true);
});

test("the code path may wrap its records: an object with the same list under `records` or `text` is read", () => {
  assert.equal(compareOutputs(spec, ai, { records: [{ id: "a", fit: "keep" }, { id: "b", fit: "drop" }] }).matched, true);
});

test("an answer that must not get lost is missed when the code says something else or nothing, and not the other way round", () => {
  const dear: CompareSpec = { ...spec, dear: ["Keep"] };
  assert.equal(compareOutputs(dear, ai, [{ id: "a", fit: "drop" }, { id: "b", fit: "drop" }]).lost, true);
  assert.equal(compareOutputs(dear, ai, [{ id: "b", fit: "drop" }]).lost, true, "it is not there at all");
  assert.equal(compareOutputs(dear, ai, [{ id: "a", fit: "keep" }, { id: "b", fit: "keep" }]).lost, undefined, "one advertisement too many is a mistake like any other");
  assert.equal(compareOutputs(spec, ai, [{ id: "a", fit: "drop" }, { id: "b", fit: "drop" }]).lost, undefined, "nobody has said that it is dear");
  const byPlace: CompareSpec = { format: "json", equal: ["ok"], dear: [false] };
  assert.equal(compareOutputs(byPlace, [{ ok: true }, { ok: false }], [{ ok: true }]).lost, true);
  assert.equal(compareOutputs(byPlace, [{ ok: false }, { ok: true }], [{ ok: false }]).lost, undefined);
});
