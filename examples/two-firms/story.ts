// What happens between a bakery and a mill, and what has to be true afterwards.
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { carry } from "../../genome/partner-gateway/steps/carry.js";
import { isReceiptFor, nameFor, pack, readCard, unpack } from "../../genome/partner-gateway/steps/parcel.js";
import { until, type Check } from "../machine.js";
import { Firm } from "./firm.js";

interface Orders {
  [number: string]: { pay?: { number: string; total: number; currency: string; due: string } } | undefined;
}

export async function play(work: string, show: (line: string) => void = () => undefined): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, saw: unknown): void => void checks.push({ name, ok, saw: typeof saw === "string" ? saw : JSON.stringify(saw) });
  mkdirSync(work, { recursive: true });
  const bakery = new Firm("bakery", join(work, "bakery"), ["flour-order", "invoice-check"], show);
  const mill = new Firm("mill", join(work, "mill"), ["order-invoice"], show);
  try {
    await tell();
  } finally {
    await Promise.all([bakery.stop(), mill.stop()]);
  }
  return checks;

  async function tell(): Promise<void> {
    // ── they get to know each other ──────────────────────────────────────────────
    const door = (f: Firm, port = "0") => f.keeps(/open on (127\.0\.0\.1:\d+)/, "partner", "door", "--port", port);
    const [ours, theirs] = await Promise.all([door(bakery), door(mill)]);
    const [bakeryAt, millAt] = [ours, theirs].map((d) => `http://${d.said}`) as [string, string];
    const [cardOfBakery, cardOfMill] = await Promise.all([bakery.says("partner", "card", "--name", "Rye Bakery Ltd", "--url", bakeryAt), mill.says("partner", "card", "--name", "Old Mill Ltd", "--url", millAt)]);
    // --yes stands for the telephone call in which they compare the letters of the key
    const free = ["--ask", "never", "--hold", "0", "--allow", "external.send", "--yes"];
    await Promise.all([bakery.says("partner", "add", "mill", millAt, "--takes", "invoice", ...free), mill.says("partner", "add", "bakery", bakeryAt, "--takes", "order", ...free)]);
    await Promise.all([bakery.says("on", "flour-order").then(() => bakery.says("on", "invoice-check")), mill.says("on", "order-invoice")]);
    await Promise.all([bakery, mill].map((f) => f.keeps(/the queue is watched/, "pump", "--stay")));

    // ── an order, and its invoice ────────────────────────────────────────────────
    const toPay = (day: string) => bakery.read<Orders>("out/cells/invoice-check/orders.json")?.[`B-${day}`]?.pay;
    await bakery.says("run", "flour-order", "--json", '{"day":"2026-12-23","kg":40}');
    const pay = await until("the invoice is back and agrees with the order", () => toPay("2026-12-23"));
    check("the bakery's worker orders, the mill's worker sends the invoice, and it agrees with the order", pay.total === 450 && pay.number === "M-B-2026-12-23", pay);
    await until("both have signed", () => [bakery, mill].every((f) => f.papers.length === 2 && f.papers.every((p) => p.receipt)));
    const inboxes = await Promise.all([bakery.says("inbox"), mill.says("inbox")]);
    check("nobody was asked on either side", inboxes.every((s) => s.includes("nothing is waiting")), inboxes.join(" | "));

    const keys = { bakery: readCard(cardOfBakery.trim()).key, mill: readCard(cardOfMill.trim()).key };
    const [here, there] = [bakery.papers, mill.papers];
    const same = here.every((p) => there.some((q) => q.id === p.id && q.parcel === p.parcel && q.receipt === p.receipt));
    const signed = here.every((p) => {
      const [paper, receipt] = [unpack(p.parcel), unpack(p.receipt!)];
      return isReceiptFor(receipt, p.parcel) && paper.from !== receipt.from && [keys.bakery, keys.mill].includes(paper.from) && [keys.bakery, keys.mill].includes(receipt.from);
    });
    check("both hold the same two papers, and each is signed by one firm and signed for by the other", same && signed, here.map((p) => `${p.kind} ${p.id.slice(0, 8)}`));
    check("the invoice names the order that it answers", unpack(here.find((p) => p.kind === "invoice")!.parcel).answers === here.find((p) => p.kind === "order")!.id, here.map((p) => unpack(p.parcel).answers ?? "-"));
    const left = await bakery.says("receipts");
    check("what has left the bakery is in its receipts, with the rule that let it go", /order to a partner's machine → mill .* by rule: mill: nobody is asked/.test(left), left);

    // ── the line is cut ──────────────────────────────────────────────────────────
    await theirs.stop();
    await bakery.says("run", "flour-order", "--json", '{"day":"2026-12-24","kg":15}');
    const waits = await until("the second order was written down", () => bakery.papers.find((p) => p.kind === "order" && !p.receipt));
    await door(mill, theirs.said.split(":")[1]);
    // by itself it goes again after a minute; a person who has just repaired the line does not wait for that
    await bakery.says("partner", "again", waits.id.slice(0, 8));
    const second = await until("the second invoice", () => toPay("2026-12-24"));
    check("with the mill's door shut the order waits, and afterwards it arrives and counts once", second.total === 450 && mill.papers.filter((p) => p.kind === "order").length === 2, second);

    // ── what must not go through ─────────────────────────────────────────────────
    const wrong = { number: "M-7", order: "B-2026-12-23", item: "rye flour", kg: 500, total: 540, currency: "EUR", due: "2027-01-06" };
    await Promise.all([
      mill.says("run", "courier", "--json", JSON.stringify({ to: "bakery", kind: "invoice", invoice: wrong })),
      bakery.says("run", "courier", "--json", JSON.stringify({ to: "mill", kind: "complaint", complaint: { order: "B-2026-12-23", what: "two bags came wet" } })),
    ]);
    await until("both have arrived", () => bakery.papers.some((p) => p.way === "in" && unpack(p.parcel).body.number === "M-7") && mill.papers.some((p) => p.kind === "complaint"));
    const seen = async (f: Firm, what: RegExp): Promise<string> => {
      let inbox = "";
      for (let i = 0; i < 20 && !what.test(inbox); i++) inbox = await f.says("inbox");
      return inbox;
    };
    const [stopped, asked] = await Promise.all([seen(bakery, /M-7/), seen(mill, /complaint/)]);
    check("a second invoice for the same order stops, and a person sees why", /the invoice M-7 from mill: there is an invoice for this order already, M-B-2026-12-23/.test(stopped), stopped);
    check("a kind that the owner has not allowed is shown to the owner first", /bakery.*complaint/.test(asked), asked);

    const stranger = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!;
    const forged = pack({ id: nameFor("x"), to: keys.mill, at: new Date().toISOString(), kind: "order", body: { number: "B-1", item: "rye flour", kg: 500, price_per_kg: 0.9, currency: "EUR" } }, stranger);
    const said = await carry(millAt, nameFor("x"), forged);
    check("an order signed with a key that nobody here knows is not taken", "refused" in said && said.refused.includes("not in our book") && !mill.papers.some((p) => p.id === nameFor("x")), said);
  }
}

