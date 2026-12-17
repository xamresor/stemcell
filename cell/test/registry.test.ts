// The routing table, and the one failure mode that keeps every green light green.
import test from "node:test";
import assert from "node:assert/strict";
import { registryDrift, StaticRegistry, type CellEntry } from "../src/registry.js";

const entry = (name: string, consumes: string[], produces: string[]): CellEntry => ({
  name,
  domain: "d",
  workflow: "w",
  consumes,
  produces,
  cell_contract_version: 1,
});

test("a registry that matches the manifests reports nothing", () => {
  const entries = [entry("a", ["t.x"], ["t.y"]), entry("b", ["t.y"], [])];
  const manifests = [
    { name: "a", consumes: ["t.x"], produces: ["t.y"] },
    { name: "b", consumes: ["t.y"], produces: [] },
  ];
  assert.deepEqual(registryDrift(entries, manifests), []);
  // order is not a difference: the registry is a set of wires, not a list
  assert.deepEqual(registryDrift([entry("a", ["t.y", "t.x"], [])], [{ name: "a", consumes: ["t.x", "t.y"], produces: [] }]), []);
});

test("a cell renamed without regenerating the registry is drift, not silence", () => {
  // Exactly the mutation: the cell exists, its manifest parses, its probes are green — and nothing
  // would ever be delivered to it, because the contact rule is computed from the registry.
  const drift = registryDrift([entry("day-brief-renamed", ["task.brief.tick"], [])], [{ name: "day-brief", consumes: ["task.brief.tick"], produces: [] }]);
  assert.equal(drift.length, 2);
  assert.match(drift.map((d) => d.problem).join(" | "), /not in the registry/);
  assert.match(drift.map((d) => d.problem).join(" | "), /does not exist here/);
});

test("an edited type is drift on both sides of the arrow", () => {
  const consumes = registryDrift([entry("a", ["t.old"], ["t.y"])], [{ name: "a", consumes: ["t.new"], produces: ["t.y"] }]);
  assert.equal(consumes.length, 1);
  assert.match(consumes[0]!.problem, /registry consumes/);

  const produces = registryDrift([entry("a", ["t.x"], [])], [{ name: "a", consumes: ["t.x"], produces: ["t.y"] }]);
  assert.equal(produces.length, 1);
  assert.match(produces[0]!.problem, /registry produces/);
});

test("the contact rule is fan-out: every consumer of a type, and nobody else", () => {
  const r = new StaticRegistry([entry("a", [], ["t.y"]), entry("b", ["t.y"], []), entry("c", ["t.y"], []), entry("d", ["t.z"], [])]);
  assert.deepEqual(
    r.consumersOf("t.y").map((c) => c.name),
    ["b", "c"],
  );
  assert.deepEqual(r.consumersOf("t.nobody"), []);
});
