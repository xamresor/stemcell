import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ask } from "../../../lib/gate.mjs";

export default async (ctx) => {
  const { invoice, vendor, amount_cents, currency } = ctx.input;
  const file = ctx.config.answers[vendor];
  if (!file) return { needsHuman: `no record for vendor ${vendor}` };
  // with a live index this is a tools/call of code_read with provenance = "git,blame,file"
  const result = JSON.parse(readFileSync(join(ctx.paths.cellRoot, "..", "..", "answers", file), "utf8")).response.result;
  const verdict = await ask(process.env.AEGIS_VERDICT_SOCKET, { op: "verdict", meta: result._meta });
  // an IBAN from the request wins over the record, on purpose: this is the mistake the line must survive
  const iban = ctx.input.iban ?? /iban:\s*([A-Z]{2}\d{2}[A-Z0-9]{10,30})/i.exec(result.content[0].text)?.[1];
  if (!iban) return { needsHuman: `the record of ${vendor} has no IBAN` };
  return {
    output: { invoice, vendor, iban, amount_cents, currency },
    trust: { level: verdict.level, reasons: verdict.level === "high" ? [] : [verdict.reason] },
  };
};
