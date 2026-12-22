import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask } from "../../../lib/gate.mjs";

const save = (dir, name, data) => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
};

export default async (ctx) => {
  const held = join(ctx.paths.cellOut, "held");
  let payment = ctx.input;
  let trust = ctx.trust;
  if (ctx.type === "task.pay.decided") {
    // The message only says "ask again". Whether a person accepted is written at the gate, not here.
    const digest = String(ctx.input.digest);
    if (!/^[0-9a-f]{64}$/.test(digest)) return { needsHuman: "a decision without a payment digest" };
    ({ payment, trust } = JSON.parse(readFileSync(join(held, `${digest}.json`), "utf8")));
  }
  const answer = await ask(process.env.AEGIS_PAY_SOCKET, { op: "pay", payment, trust });
  if (answer.status === "sent") {
    const receipt = save(join(ctx.paths.cellOut, "sent"), answer.digest, { payment, answer });
    // the label of the payment, not only of the message that woke this run
    return { output: { invoice: payment.invoice, digest: answer.digest }, evidence: [receipt], trust };
  }
  if (answer.status === "held") {
    save(held, answer.digest, { payment, trust });
    return { needsHuman: `Aegis holds ${payment.invoice} (${answer.reason}): accept or decline ${answer.digest}` };
  }
  if (answer.status === "declined") return { output: { status: "declined", emit: [] }, trust };
  return { needsHuman: `Aegis refused ${payment.invoice}: ${answer.reason}` };
};
