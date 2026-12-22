// One worker in a process of its own: take what waits in the queue, print the receipts, exit.
// Started by scenarios.ts, inside the jail when there is one.
import { join, resolve } from "node:path";
import { Ledger, Spool, SqliteJournal, realClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, loadManifest } from "../../cell/src/index.js";

export const HERE = resolve(import.meta.dirname);
export const CELLS = ["mail-in", "invoice-due", "vendor-lookup", "payment-send"];
export const registry = () => new StaticRegistry(CELLS.map((n) => loadManifest(join(HERE, "genome", n, "cell.toml"))));

if (process.argv[1] === import.meta.filename) {
  const [name, instance] = process.argv.slice(2);
  const medium = {
    delivery: new Spool(join(instance!, "out", "bus.sqlite")),
    journal: new SqliteJournal(join(instance!, "out", "events.sqlite")),
    budget: new Ledger(join(instance!, "out", "budget.sqlite"), { limitUsd: 1 }),
    clock: realClock,
  };
  const cell = await Cell.open({ cellRoot: join(HERE, "genome", name!), orgRoot: HERE, instanceRoot: instance!, medium, registry: registry() });
  console.log(JSON.stringify(await cell.pump(20)));
}
