// `queue`: what lies in the queue, and `queue drop`: the owner does not want some of it done any more.
//
// WHY (2026-12-31, issue 3 on GitHub). A worker's process stood still while the clock went on, and 250 old scans lay in
// its queue. Only the newest one was wanted, and the way to get rid of the others was a DELETE in our database by hand.
// What is dropped stays in the store for as long as a done message does, and the journal gets a line about it.
import type { Lying, Medium } from "@stem-cell/medium";
import type { Args } from "./args.js";
import { cellNames, registry } from "./context.js";

const USAGE = `stem-cell queue [<cell>]
stem-cell queue drop <cell> [--type <type>] [--older 12h] [--yes]`;

/** The kind of the journal's line. It is no step, so nothing that counts steps sees it. */
export const DROP_KIND = "queue_drop";

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "30m", "12h", "7d". */
function lengthOf(text: string): number {
  const [, n, unit] = /^(\d+)([mhd])$/.exec(text) ?? [];
  if (!n) throw new Error(`--older is a number of minutes, hours or days (30m, 12h, 7d), got "${text}"`);
  return Number(n) * UNITS[unit as keyof typeof UNITS];
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** One line for each type: how many, and from when to when. */
function byType(messages: Lying[]): string[] {
  return [...new Set(messages.map((l) => l.type))].map((type) => {
    const of = messages.filter((l) => l.type === type);
    const times = of.map((l) => l.createdMs);
    const [first, last] = [utc(Math.min(...times)), utc(Math.max(...times))];
    const tried = of.filter((l) => l.attempts > 0).length;
    return `    ${of.length} × ${type}, ${first === last ? first : `${first} … ${last}`}${tried ? ` · ${tried} of them tried already, so a part of the work may be done` : ""}`;
  });
}

function show(m: Medium, name: string | undefined): number {
  const cells = name === undefined ? m.delivery.holding() : [name];
  if (!cells.length) console.log("nothing lies in the queue");
  for (const cell of cells) {
    const lying = m.delivery.lying(cell);
    const limit = registry?.all().find((c) => c.name === cell)?.queue_limit;
    const more = [
      [m.delivery.depth(cell) - lying.length, "in work"],
      [m.delivery.waiting(cell).count, "waiting for a time they were given"],
      [m.delivery.deadCount(cell), "given up after every try"],
    ] as const;
    console.log(`${cell} · ${lying.length} lying${limit === undefined ? "" : ` (its limit is ${limit})`}${more.map(([n, what]) => (n ? ` · ${n} ${what}` : "")).join("")}`);
    for (const line of byType(lying)) console.log(line);
  }
  return 0;
}

function drop(m: Medium, cell: string, args: Args): number {
  const type = args.text("type");
  const older = args.text("older");
  const before = older === undefined ? undefined : m.clock.now() - lengthOf(older);
  const chosen = m.delivery.lying(cell).filter((l) => (type === undefined || l.type === type) && (before === undefined || l.createdMs < before));
  if (!chosen.length) {
    console.log(`nothing like that lies in the queue of ${cell}`);
    return 0;
  }
  if (!args.has("yes")) {
    console.log(`${cell} would lose ${chosen.length} message(s), and nothing has changed yet:\n${byType(chosen).join("\n")}\nTo drop them, say the same with --yes`);
    return 0;
  }
  const gone = new Set(m.delivery.drop(cell, chosen.map((l) => l.seq)));
  const dropped = chosen.filter((l) => gone.has(l.seq));
  const taken = chosen.length - dropped.length;
  if (dropped.length) {
    m.journal.appendDtc({
      kind: DROP_KIND, step: DROP_KIND, executor: "code", outputHash: "", status: "ok", ms: 0,
      cell, runId: `${DROP_KIND}:${cell}:${m.clock.now()}`, count: dropped.length,
      ...(type === undefined ? {} : { type }), ...(older === undefined ? {} : { older }),
      messages: dropped.map((l) => ({ key: l.idemKey, type: l.type, at: new Date(l.createdMs).toISOString() })),
    });
  }
  console.log(`✅ ${cell} lost ${dropped.length} message(s), and the journal says which${dropped.length ? `:\n${byType(dropped).join("\n")}` : ""}`);
  if (taken) console.log(`· ${taken} more were taken by the worker in the meantime, and stay with it`);
  return 0;
}

export function queue(m: Medium, args: Args): number {
  const [first, second] = args.names;
  const dropping = first === "drop";
  const cell = dropping ? second : first;
  const options = args.has("yes") || args.text("type") !== undefined || args.text("older") !== undefined;
  if (dropping ? !cell : second !== undefined || options) throw new Error(USAGE);
  // one that is gone may still have messages, and they are what somebody wants to see here
  if (cell !== undefined && !cellNames.includes(cell) && !m.delivery.holding().includes(cell)) throw new Error(`no such worker: ${cell}`);
  return dropping ? drop(m, cell!, args) : show(m, cell);
}
