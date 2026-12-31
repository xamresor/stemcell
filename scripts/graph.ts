#!/usr/bin/env tsx
// The wiring map, drawn from the registry rather than from memory.
//
//   npx tsx scripts/graph.ts              the map plus what is wrong with it
//   npx tsx scripts/graph.ts --mermaid    just the diagram
//   npx tsx scripts/graph.ts --json
//
// A hand-drawn architecture diagram is out of date by Wednesday. This one is generated from the
// registry, which is generated from the manifests, so it cannot flatter us — and it names the three
// things a picture usually hides:
//
//   dangling produce   a cell emits a type nobody listens to. The work is done and dropped.
//   dangling consume   a cell waits for a type nobody emits — and nothing schedules either. It will sit
//                      idle forever. (The schedule counts as an announcer; otherwise every scheduled
//                      cell reads as broken.)
//   isolated           a cell wired to nothing. Fine for an observer, a bug for a worker.
//
// That last set is why this script exists rather than a docs page: in v2 it found the self-building
// loop hanging open — the nurse asked for a cell using one type name, and the smith listened for
// another. Same intent, two words, and nothing connected them.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OrganismRegistry } from "../cell/src/genomes.js";
import { chainsOf } from "../cell/src/chains.js";
import type { CellEntry } from "../cell/src/registry.js";
import { loadScheduledTypes } from "../cell/src/schedule.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INSTANCE = resolve(process.env.STEM_CELL_INSTANCE ?? ROOT);
const cells = new OrganismRegistry(join(ROOT, "registry", "cells.toml"), ROOT, INSTANCE).all();
// A scheduled occasion is announced by config/schedule.json and by no cell at all. Counting only
// manifests reported seven cells as waiting for a message nobody sends — including the nurse, waiting
// for the type that wakes her — which is a wiring map that cries wolf. Same fix as the nurse's own
// check (2026-08-02): the schedule announces too.
const scheduled = loadScheduledTypes(ROOT, INSTANCE);

interface Edge {
  from: string;
  to: string;
  type: string;
}

const edges: Edge[] = [];
for (const producer of cells) {
  for (const type of producer.produces) {
    for (const consumer of cells) {
      if (consumer.name !== producer.name && consumer.consumes.includes(type)) edges.push({ from: producer.name, to: consumer.name, type });
    }
  }
}

const allProduced = new Set([...cells.flatMap((c) => c.produces), ...scheduled]);
const allConsumed = new Set(cells.flatMap((c) => c.consumes));
const danglingProduce = cells.flatMap((c) => c.produces.filter((t) => !allConsumed.has(t)).map((t) => ({ cell: c.name, type: t })));
const danglingConsume = cells.flatMap((c) => c.consumes.filter((t) => !allProduced.has(t)).map((t) => ({ cell: c.name, type: t })));
const isolated = cells.filter((c) => !c.consumes.length && !c.produces.length);
const serves = (c: CellEntry): boolean => Boolean(c.ui?.port);

function mermaid(): string {
  const byDomain = new Map<string, CellEntry[]>();
  for (const c of cells) byDomain.set(c.domain, [...(byDomain.get(c.domain) ?? []), c]);
  const id = (name: string): string => name.replace(/-/g, "_");

  const lines = ["graph LR"];
  for (const [domain, group] of [...byDomain.entries()].sort()) {
    lines.push(`  subgraph ${id(domain)}["${domain}"]`);
    for (const c of group) {
      lines.push(`    ${serves(c) ? `${id(c.name)}["${c.name}<br/><small>:${c.ui?.port}</small>"]` : `${id(c.name)}("${c.name}")`}`);
    }
    lines.push("  end");
  }
  for (const e of edges) lines.push(`  ${id(e.from)} -->|"${e.type}"| ${id(e.to)}`);
  for (const [i, d] of danglingProduce.entries()) {
    lines.push(`  void${i}(["nobody listens"]):::dangling`);
    lines.push(`  ${id(d.cell)} -.->|"${d.type}"| void${i}`);
  }
  for (const [i, d] of danglingConsume.entries()) {
    lines.push(`  src${i}(["nobody emits"]):::dangling`);
    lines.push(`  src${i} -.->|"${d.type}"| ${id(d.cell)}`);
  }
  lines.push("  classDef dangling stroke-dasharray: 4 3,color:#b33");
  return lines.join("\n");
}

if (process.argv.includes("--mermaid")) {
  console.log(mermaid());
  process.exit(0);
}
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ cells: cells.map((c) => ({ name: c.name, domain: c.domain, workflow: c.workflow, consumes: c.consumes, produces: c.produces, origin: c.origin })), chains: chainsOf(cells), edges, danglingProduce, danglingConsume, isolated: isolated.map((c) => c.name) }, null, 2));
  process.exit(0);
}

console.log(`🗺  ${cells.length} cell(s) · ${edges.length} live connection(s)\n`);
console.log("```mermaid");
console.log(mermaid());
console.log("```\n");

const chains = chainsOf(cells);
if (chains.length) {
  console.log("workers that do one thing together (`workflow` in their manifests):");
  for (const c of chains) console.log(`  ${c.name}: ${c.cells.join(", ")}`);
  console.log("");
}
if (edges.length) {
  console.log("connections that exist:");
  for (const e of edges) console.log(`  ${e.from} → ${e.to}   ${e.type}`);
  console.log("");
}
if (danglingProduce.length) {
  console.log("⚠️  produced, nobody listens — the work is done and dropped:");
  for (const d of danglingProduce) console.log(`  ${d.cell} emits ${d.type}`);
  console.log("");
}
if (danglingConsume.length) {
  console.log("·  waited for, nobody emits — these cells are idle, which is a legitimate state:");
  for (const d of danglingConsume) console.log(`  ${d.cell} waits for ${d.type}`);
  console.log("");
}
if (isolated.length) {
  console.log("· wired to nothing (fine for an observer, a bug for a worker):");
  for (const c of isolated) console.log(`  ${c.name}`);
  console.log("");
}
console.log(
  `Read it as a health signal, not a picture: ${edges.length} connection(s) for ${cells.length} cell(s).\n` +
    `Chains form because one cell's produces[] is another's consumes[], and for no other reason.`,
);
