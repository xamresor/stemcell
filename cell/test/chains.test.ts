// `workflow` names the chain a worker belongs to. The pages show its workers together, in the order their messages go.
import test from "node:test";
import assert from "node:assert/strict";
import { chainsOf } from "../src/chains.js";
import { parseManifest } from "../src/manifest.js";

const cell = (name: string, workflow: string | undefined, consumes: string[] = [], produces: string[] = []) => ({ name, workflow, consumes, produces });

const manifest = (line: string): string =>
  `name = "a"\ndomain = "d"\n${line}\ncell_contract_version = 1\nconsumes = []\nproduces = []\nconcurrency = 1\nqueue_limit = 5\nneeds = []\neffects = []\n[[steps]]\nname = "s"\nexecutor = "code"\nmodule = "steps/s.ts"\n`;

test("a worker may belong to no chain, and an empty name is not a chain", () => {
  assert.equal(parseManifest(manifest("")).workflow, undefined);
  assert.ok(!("workflow" in parseManifest(manifest(""))));
  assert.equal(parseManifest(manifest('workflow = "flour"')).workflow, "flour");
  assert.throws(() => parseManifest(manifest('workflow = ""')), /workflow: the name of a chain/);
  assert.throws(() => parseManifest(manifest("workflow = 3")), /workflow: the name of a chain/);
});

test("a chain is two workers or more, across domains, in the order their messages go", () => {
  const chains = chainsOf([
    cell("write", "letters", ["t.judged"], ["t.written"]),
    cell("alone", "alone"),
    cell("ledger", "letters", ["t.said"]),
    cell("judge", "letters", ["t.found"], ["t.judged"]),
    cell("nobody", undefined, ["t.found"]),
    cell("search", "letters", ["t.due"], ["t.found"]),
    cell("b", "again"),
    cell("a", "again"),
  ]);
  assert.deepEqual(chains, [
    { name: "again", cells: ["a", "b"] },
    // the ledger hears somebody outside of the chain, so its place in the row is not known: it comes last
    { name: "letters", cells: ["search", "judge", "write", "ledger"] },
  ]);
});

test("a ring still has an order: it goes on from where the messages have come", () => {
  const ring = [
    cell("audit", "revision", ["t.listed"], ["t.audited"]),
    cell("list", "revision", ["t.sent"], ["t.listed"]),
    cell("page", "revision", ["t.listed", "t.audited"], ["t.sent"]),
  ];
  assert.deepEqual(chainsOf(ring), [{ name: "revision", cells: ["list", "audit", "page"] }]);
  const back = [cell("a-send", "bids", ["t.send"], ["t.done"]), cell("desk", "bids", ["t.new", "t.done"], ["t.send"]), cell("find", "bids", [], ["t.new"])];
  assert.deepEqual(chainsOf(back), [{ name: "bids", cells: ["find", "desk", "a-send"] }]);
});
