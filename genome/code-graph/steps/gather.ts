// The IMPURE half: read the prebuilt graphify graph (graphify-out/graph.json) into a small
// overview the landing map renders. Read-only; unknown is first-class (missing graph → the gate
// catches it, callers here get a zeroed overview rather than a crash).
import { existsSync, readFileSync } from "node:fs";

export interface GraphOptions {
  graphPath: string;
}

interface GNode {
  id: string;
  label?: string;
  type?: string;
  domain?: string;
  source_file?: string;
}
interface GLink {
  source: string;
  target: string;
  relation?: string;
  confidence?: string;
}

export interface Count {
  key: string;
  count: number;
}
export interface GraphState {
  graphPath: string;
  exists: boolean;
  builtAtCommit?: string;
  nodeCount: number;
  edgeCount: number;
  types: Count[];
  domains: Count[];
  relations: Count[];
  confidence: Count[];
  modules: Count[]; // top-level source dir (genome / cells/<name>)
}

const tally = (items: (string | undefined)[]): Count[] => {
  const m = new Map<string, number>();
  for (const i of items) {
    const k = i && i.length ? i : "—";
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
};

const moduleOf = (sourceFile?: string): string => {
  if (!sourceFile) return "—";
  const parts = sourceFile.split("/");
  if (parts[0] === "cells" && parts[1]) return `cells/${parts[1]}`;
  return parts[0] ?? "—";
};

export function gatherGraph(o: GraphOptions): GraphState {
  const empty: GraphState = {
    graphPath: o.graphPath,
    exists: false,
    nodeCount: 0,
    edgeCount: 0,
    types: [],
    domains: [],
    relations: [],
    confidence: [],
    modules: [],
  };
  if (!existsSync(o.graphPath)) return empty;
  const g = JSON.parse(readFileSync(o.graphPath, "utf8")) as {
    nodes?: GNode[];
    links?: GLink[];
    built_at_commit?: string;
  };
  const nodes = g.nodes ?? [];
  const links = g.links ?? [];
  return {
    graphPath: o.graphPath,
    exists: true,
    // absent means absent: with exactOptionalPropertyTypes an explicit `undefined` is a different
    // thing from a missing key, and the contract says this field may simply not be there
    ...(g.built_at_commit !== undefined ? { builtAtCommit: g.built_at_commit } : {}),
    nodeCount: nodes.length,
    edgeCount: links.length,
    types: tally(nodes.map((n) => n.type)),
    domains: tally(nodes.filter((n) => n.type !== "domain").map((n) => n.domain)).slice(0, 18),
    relations: tally(links.map((l) => l.relation)),
    confidence: tally(links.map((l) => l.confidence)),
    modules: tally(nodes.map((n) => moduleOf(n.source_file))).slice(0, 14),
  };
}
