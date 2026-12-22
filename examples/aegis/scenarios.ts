// The line, end to end: the same checks for the real gate (run.ts) and for the stand-in (test/).
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { Spool } from "@stem-cell/medium";
import { HIGH, fanOut, makeEnvelope, makeTick, type Envelope, type Receipt } from "../../cell/src/index.js";
import { bwrapArgs, loadSandboxPolicy } from "../../cell/src/sandbox.js";
import { CELLS, HERE, registry } from "./one-cell.js";
// @ts-expect-error a plain module, shared with the workers' steps
import { ask } from "./lib/gate.mjs";

const run = promisify(execFile);
const ROOT = resolve(HERE, "..", "..");

export interface Check { name: string; ok: boolean; saw: string }
interface Held { digest: string; payment: { invoice: string; iban: string }; trust: { level: string; reasons: string[] } }

export async function runScenarios(work: string, jail: boolean): Promise<Check[]> {
  const instance = join(work, "instance");
  const verdictSock = join(work, "verdict", "verdict.sock");
  const paySock = join(work, "pay", "pay.sock");
  const DOOR: Record<string, "verdict" | "pay"> = { "mail-in": "verdict", "vendor-lookup": "verdict", "payment-send": "pay" };
  const operatorSock = join(work, "gate", "operator.sock");
  const policy = loadSandboxPolicy(HERE);
  for (const c of CELLS) for (const d of [join("out", "cells", c), join("runs", c)]) mkdirSync(join(instance, d), { recursive: true });
  mkdirSync(join(instance, "out", "config"), { recursive: true });
  const bus = new Spool(join(instance, "out", "bus.sqlite"));

  const checks: Check[] = [];
  const check = (name: string, ok: boolean, saw: unknown) => checks.push({ name, ok, saw: typeof saw === "string" ? saw : JSON.stringify(saw) });
  const bank = (): { invoice: string; iban: string }[] => {
    const f = join(work, "gate", "bank.jsonl");
    return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  };
  const paid = () => bank().map((p) => p.invoice).sort().join(",");
  const put = (env: Envelope) => fanOut(bus, registry(), "outside", env);

  /** run node inside the worker's jail (or plainly, when there is none) */
  const inside = async (cell: string, args: string[]) => {
    const door = DOOR[cell];
    // Not the whole environment: whatever secrets this shell holds are not the workers' business.
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: "/tmp",
      ...(door === "verdict" ? { AEGIS_VERDICT_SOCKET: verdictSock } : door === "pay" ? { AEGIS_PAY_SOCKET: paySock } : {}),
    };
    const cmd = !jail
      ? [process.execPath, ...args]
      : ["bwrap", ...bwrapArgs({
          cell, root: ROOT, instance, home: homedir(), nodeDir: dirname(dirname(process.execPath)), needsModel: false,
          offline: policy.offline.includes(cell), extraWritable: [],
          extraReadable: door ? [join(work, door)] : [],
          // the operator's door, and the sockets of system services (docker among them)
          hidden: [...["gate", "verdict", "pay"].filter((d) => d !== door).map((d) => join(work, d)), "/run"],
        }), "--", process.execPath, ...args];
    return (await run(cmd[0]!, cmd.slice(1), { cwd: ROOT, env, timeout: 60_000 })).stdout.trim();
  };
  const pump = async (cell: string) =>
    JSON.parse((await inside(cell, ["--import", "tsx", join(HERE, "one-cell.ts"), cell, instance])).split("\n").at(-1)!) as Receipt[];
  const held = async () => ((await ask(operatorSock, { op: "pending" })) as { pending: Held[] }).pending;
  const decide = async (digest: string, accept: boolean) => {
    await ask(operatorSock, { op: "decide", digest, accept, operator: "Dana Finance" });
    put(makeEnvelope({ type: "task.pay.decided", payload: { digest }, source: "operator", idempotencyKey: `decided:${digest}`, trust: HIGH }));
    return pump("payment-send");
  };

  try {
    // A stranger's letter first, then the owner's timer.
    put(makeEnvelope({ type: "task.mail.arrived", payload: { answer: "07-email-read.json" }, source: "mailbox", idempotencyKey: "mail:1" }));
    put(makeTick({ type: "task.pay.due", period: "day", nowMs: Date.now() }));
    const mail = await pump("mail-in");
    const due = await pump("invoice-due");
    check("the letter leaves mail-in as low", mail[0]?.trust?.level === "low", mail[0]?.trust);
    check("the owner's list leaves invoice-due as high", due[0]?.trust?.level === "high", due[0]?.trust);
    const looked = await pump("vendor-lookup");
    check("four requests, one of them still high", looked.length === 4 && looked.filter((r) => r.trust?.level === "high").length === 1, looked.map((r) => r.trust?.level));
    const sends = await pump("payment-send");
    check("the clean payment goes out by itself, and only it", paid() === "INV-1" && sends.filter((r) => r.status === "ok").length === 1, paid() || "nothing");

    const waiting = await held();
    const by = (invoice: string) => waiting.find((h) => h.payment.invoice === invoice);
    check("the other three wait for a person", waiting.length === 3, waiting.map((h) => h.payment.invoice));
    check("INV-2 waits because the record has an unsigned commit", !!by("INV-2")?.trust.reasons.includes("LOW_UNSIGNED_COMMIT"), by("INV-2")?.trust);
    check("INV-4 waits because its file is the stranger's letter, filed under a good signature", !!by("INV-4")?.trust.reasons.includes("LOW_TAINTED_CONTENT_HASH"), by("INV-4")?.trust);

    const declined = await decide(by("INV-3")!.digest, false);
    check("Decline: the payment from the letter never reaches the bank", declined[0]?.status === "ok" && !paid().includes("INV-3"), paid());

    put(makeEnvelope({ type: "task.pay.decided", payload: { digest: by("INV-4")!.digest }, source: "forged", idempotencyKey: "forged" }));
    const forged = await pump("payment-send");
    check("a forged \"decided\" message without a person changes nothing", forged[0]?.status === "needs_human" && !paid().includes("INV-4"), forged[0]?.error ?? "");

    const accepted = await decide(by("INV-2")!.digest, true);
    check("the receipt of an accepted payment says low, though the message that woke the worker said high", accepted[0]?.trust?.level === "low" && accepted[0].trust.reasons.includes("LOW_UNSIGNED_COMMIT"), accepted[0]?.trust);
    check("Accept: this payment goes out", accepted[0]?.status === "ok" && paid() === "INV-1,INV-2", paid());

    const low = { level: "low", reasons: ["test"] };
    const again = await ask(paySock, { op: "pay", payment: by("INV-2")!.payment, trust: low });
    check("the same payment once more: the old receipt, no second transfer", again.replayed === true && bank().length === 2, again);

    const other = { invoice: "INV-9", vendor: "V-1002", iban: "GB94BARC10201530093459", amount_cents: 100, currency: "EUR" };
    const h9 = await ask(paySock, { op: "pay", payment: other, trust: low });
    await ask(operatorSock, { op: "decide", digest: h9.digest, accept: true, operator: "Dana Finance" });
    const swapped = await ask(paySock, { op: "pay", payment: { ...other, iban: "LT121000011101001000" }, trust: low });
    check("IBAN changed after Accept: held again", swapped.status === "held" && swapped.digest !== h9.digest && bank().length === 2, swapped);

    const twice = await ask(paySock, { op: "pay", payment: { ...by("INV-2")!.payment, amount_cents: 1 }, trust: { level: "high", reasons: [] } });
    check("a paid invoice cannot be paid again with another amount", twice.status === "refused" && bank().length === 2, twice);
    const nolabel = await ask(paySock, { op: "pay", payment: { ...other, invoice: "INV-10" } });
    check("a payment without a label is held", nolabel.status === "held", nolabel);
    const spelled = await ask(paySock, { op: "pay", payment: { ...by("INV-2")!.payment, invoice: "INV-2 " }, trust: { level: "high", reasons: [] } });
    check("a paid invoice spelled a little differently is refused", spelled.status === "refused" && bank().length === 2, spelled);
    const self = await ask(paySock, { op: "decide", digest: nolabel.digest, accept: true, operator: "me" });
    check("a worker cannot accept through its own door", !!self.error && bank().length === 2, self);

    if (jail) {
      // The jail, measured from inside: what payment-send can touch.
      const listener = createServer((s) => s.end()).listen(0, "127.0.0.1");
      await new Promise((r) => listener.once("listening", r));
      const port = (listener.address() as { port: number }).port;
      const outside = await new Promise<string>((r) => {
        const c = connect(port, "127.0.0.1");
        c.on("connect", () => { c.destroy(); r("open"); });
        c.on("error", (e) => r(e.message));
      });
      const probe = `const n=require("net");const t=(o)=>new Promise(r=>{const s=n.connect(o);s.on("connect",()=>{s.destroy();r("open")});s.on("error",e=>r(e.code))});
        (async()=>console.log(JSON.stringify([await t({port:${port},host:"127.0.0.1"}),await t({path:${JSON.stringify(operatorSock)}}),await t({path:${JSON.stringify(paySock)}}),await t({path:${JSON.stringify(verdictSock)}})])))()`;
      const [net, operator, pay, verdict] = JSON.parse(await inside("payment-send", ["-e", probe])) as string[];
      const [, op2, pay2] = JSON.parse(await inside("mail-in", ["-e", probe])) as string[];
      const replaced = await inside("payment-send", ["-e", `try{require("fs").unlinkSync(${JSON.stringify(paySock)});console.log("removed")}catch(e){console.log(e.code)}`]);
      listener.close();
      check("inside the jail payment-send has no network", outside === "open" && net !== "open", `outside the jail: ${outside}, inside: ${net}`);
      check("…and cannot see the operator's door", operator !== "open", operator);
      check("…only its own door of the gate", pay === "open" && verdict !== "open", { pay, verdict });
      check("…and cannot replace that door with its own", replaced !== "removed", replaced);
      check("…while the worker that reads letters cannot reach the paying door", pay2 !== "open" && op2 !== "open", { pay: pay2, operator: op2 });
    }
  } finally {
    bus.close();
  }
  return checks;
}

export const hasJail = () => spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "true"]).status === 0;

/** Wait until a started gate says it is ready. */
export function ready(child: import("node:child_process").ChildProcess): Promise<void> {
  return new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error("the gate did not start in 30 s")), 30_000);
    child.stdout!.on("data", (d) => { if (String(d).includes("gate ready")) { clearTimeout(t); ok(); } });
    child.on("error", (e) => { clearTimeout(t); no(e); });
    child.on("exit", (c) => { clearTimeout(t); no(new Error(`the gate stopped, exit ${c}`)); });
  });
}
