// Which workers do one thing together. A worker names its chain in the manifest (`workflow`), and this puts the ones
// that name the same into a row. For people only: messages go by produces[] ∩ consumes[] and by nothing else (registry.ts).
import type { CellEntry } from "./registry.js";

export interface Chain {
  name: string;
  /** in the order their messages go; whoever trades no message with the others comes last */
  cells: string[];
}

type Link = Pick<CellEntry, "name" | "workflow" | "consumes" | "produces">;

const feeds = (a: Link, b: Link): boolean => a !== b && a.produces.some((t) => b.consumes.includes(t));

function inOrder(cells: Link[]): Link[] {
  const named = [...cells].sort((a, b) => (a.name < b.name ? -1 : 1));
  const linked = named.filter((c) => named.some((o) => feeds(o, c) || feeds(c, o)));
  const pull = (c: Link): number => linked.filter((o) => feeds(o, c)).length - linked.filter((o) => feeds(c, o)).length;
  const left = [...linked];
  const row: Link[] = [];
  while (left.length) {
    const next =
      left.find((c) => !left.some((o) => feeds(o, c))) ??
      // a ring: go on from where the messages have come, and before that begin with the one that gives more than it takes
      left.find((c) => row.some((o) => feeds(o, c))) ??
      left.reduce((best, c) => (pull(c) < pull(best) ? c : best));
    row.push(next);
    left.splice(left.indexOf(next), 1);
  }
  return [...row, ...named.filter((c) => !linked.includes(c))];
}

/** One worker is no chain: a name that nobody else gives is left out. */
export function chainsOf(cells: Link[]): Chain[] {
  return [...new Set(cells.flatMap((c) => c.workflow ?? []))]
    .sort()
    .map((name) => ({ name, cells: cells.filter((c) => c.workflow === name) }))
    .filter((c) => c.cells.length > 1)
    .map((c) => ({ name: c.name, cells: inOrder(c.cells).map((x) => x.name) }));
}
