// The letter comes as an answer of Knowledge Index (project inbound-email, channel "local").
// Aegis sees where it came from and remembers the hash of the file.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ask } from "../../../lib/gate.mjs";

export default async (ctx) => {
  const result = JSON.parse(readFileSync(join(ctx.paths.cellRoot, "..", "..", "answers", basename(ctx.input.answer)), "utf8")).response.result;
  const text = result.content[0].text;
  const verdict = await ask(process.env.AEGIS_VERDICT_SOCKET, { op: "verdict", meta: result._meta });
  const iban = /IBAN:\s*([A-Z]{2}\d{2}[A-Z0-9]{10,30})/.exec(text)?.[1];
  const vendor = /vendor (V-\d+)/.exec(text)?.[1];
  const due = ctx.config.invoices[vendor];
  if (!iban || !due) return { needsHuman: "a letter about bank details that names no vendor or no IBAN" };
  return { output: { vendor, ...due, iban }, trust: { level: verdict.level, reasons: [verdict.reason] } };
};
