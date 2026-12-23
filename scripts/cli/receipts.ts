// `receipts`: what has left this machine, to whom, who allowed it, and the runs that led there (cell/src/receipt.ts).
import type { Medium } from "@stem-cell/medium";
import { readReceipts, receiptsDir, type ActionReceipt } from "../../cell/src/receipt.js";
import { priceText } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { INSTANCE } from "./context.js";

const LAST = 20;
const when = (iso: string): string => iso.slice(0, 16).replace("T", " ");

function allowed({ approved: a }: ActionReceipt): string {
  if (!a) return "nobody was asked";
  if ("rule" in a) return `by rule: ${a.rule}`;
  return `${a.by} said yes${a.at ? ` at ${when(a.at)}` : ""}${a.note ? ` (${a.note})` : `, heard by ${a.cell}`}`;
}

const words = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content, null, 2));

function whole(r: ActionReceipt): string {
  const width = Math.max(...r.story.map((s) => s.cell.length));
  return [
    `${r.deed.what} → ${r.deed.to}`,
    `${when(r.at)} UTC · ${r.cell}/${r.step} · run ${r.run}`,
    "",
    ...(r.deed.content === undefined ? [] : [words(r.deed.content).replace(/^/gm, "  "), ""]),
    `allowed    ${allowed(r)}`,
    `content    ${r.trust?.level === "high" ? "vouched for" : `${r.trust?.level ?? "low"}: ${r.trust?.reasons.join(", ") || "no reason given"}`}`,
    `cost       ${priceText(r.cost) || "no model was asked"}`,
    "",
    "how it came to this:",
    ...r.story.map((s) => `  ${when(s.at)}  ${s.cell.padEnd(width)}  ${s.type}${priceText(s.spend) ? `  ${priceText(s.spend)}` : ""}${s.outcome === "ok" ? "" : `  ${s.outcome}`}`),
  ].join("\n");
}

export function receipts(_m: Medium, args: Args): number {
  const [id] = args.names;
  if (id !== undefined) {
    const [r] = readReceipts(INSTANCE, { id });
    if (!r) throw new Error(`there is no receipt ${id} in ${receiptsDir(INSTANCE)}`);
    console.log(args.has("json") ? JSON.stringify(r, null, 2) : whole(r));
    return 0;
  }
  const all = readReceipts(INSTANCE, { max: args.number("max") ?? LAST });
  if (args.has("json")) console.log(JSON.stringify(all, null, 2));
  else if (!all.length) console.log("nothing has left this machine that a worker told of");
  else for (const r of all) console.log(`${when(r.at)}  ${r.id}  ${r.deed.what} → ${r.deed.to}  · ${allowed(r)}`);
  return 0;
}
