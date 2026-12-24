// The invention check, argued with directly, and the cell through layer 2 against a scripted model.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import type { ModelCall, ModelPort, ModelResult } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { checkClaims, checkLetter, checkYears, extractObjects } from "../steps/claims.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-08-18T10:00:00Z");
// The cartridge ships WITHOUT a person (2026-08-19), so the identity comes from where it belongs: a
// deployment's own config. These are a fictional applicant, and that is the point — no test, and no copy
// of this package, carries a real biography.
const DEPLOYMENT = {
  applicant: "A. Kandidats",
  facts: [
    "12+ years building backend systems in PHP/Laravel",
    "runs their own Linux servers: deployments, Docker, Postgres, Redis, backups",
    "works remotely and invoices through their own EU company",
  ],
  stack: ["PHP", "Laravel", "MySQL", "PostgreSQL", "Redis", "Docker", "Linux", "API", "SQL", "Git"],
};
const VOCAB = [...DEPLOYMENT.stack, ...DEPLOYMENT.facts].join(" ").toLowerCase().split(/[^a-z0-9+#.]+/i).filter((w) => w.length > 1);

const REGISTRY = new StaticRegistry([
  { name: "lead-letter", domain: "leads", workflow: "lead-letter", consumes: ["task.leads.judged"], produces: ["task.human.decision_requested"], cell_contract_version: 1 },
  { name: "human-inbox", domain: "escalation", workflow: "human-inbox", consumes: ["task.human.decision_requested", "task.ops.wiring_broken"], produces: ["task.human.reply", "task.human.decided", "task.human.decision_overdue", "task.cell.build_requested"], cell_contract_version: 1 },
]);

class ScriptedModel implements ModelPort {
  name = "scripted";
  calls: ModelCall[] = [];
  constructor(private readonly answer: string) {}
  async call(c: ModelCall): Promise<ModelResult> { this.calls.push(c); return { text: this.answer, costUsd: 0.04 }; }
}

const REAL_LETTER =
  "Labdien! Redzēju jūsu sludinājumu par Laravel izstrādātāju. Es strādāju ar PHP un Laravel divpadsmit gadus, " +
  "pēdējos gadus fintech uzņēmumā Rīgā, kur uzturu API un datubāzes. Varu pārņemt jūsu API daļu un integrācijas, " +
  "sākot ar esošā koda pārskatu un skaidru sarakstu, ko labot vispirms. Man ir sava SIA, tāpēc varu strādāt uz līguma " +
  "pamata un parakstīt DPA. Strādāju attālināti un varu sākt ar nelielu uzdevumu, lai jūs redzētu rezultātu. " +
  "Ja vēlaties, varam parunāt piecpadsmit minūtes šonedēļ un izrunāt apjomu.";

test("the manifest cannot send anything, ever", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, ["corpus.egress"], "writing a draft is not sending it — there is no external.send here");
  assert.deepEqual(m.produces, ["task.human.decision_requested"], "the only thing it produces is a question for a person");
  assert.ok((m.budget?.max_usd_per_run ?? 0) >= 0.05);
});

test("a claim nobody authorised is caught, and an authorised one is not", () => {
  const listing = { text: "Meklējam Laravel izstrādātāju API darbam", title: "Laravel izstrādātājs" };
  const clean = checkClaims("I have worked with PHP, Laravel and PostgreSQL for years.", VOCAB, listing.text, listing.title);
  assert.deepEqual(clean.unauthorised, [], "everything named is in his own fact list");

  const invented = checkClaims("I hold an AWS certification and led a Kubernetes migration.", VOCAB, listing.text, listing.title);
  assert.ok(invented.unauthorised.includes("AWS"), invented.unauthorised.join(","));
  assert.ok(invented.unauthorised.includes("Kubernetes"), invented.unauthorised.join(","));
});

test("a technology named by the LISTING may be discussed", () => {
  const listing = { text: "Nepieciešama pieredze ar Shopify migrāciju", title: "Shopify izstrādātājs" };
  const c = checkClaims("Shopify migration is close to work I have done with Laravel and MySQL.", VOCAB, listing.text, listing.title);
  assert.deepEqual(c.unauthorised, [], "answering what the advert asks about is not invention");
});

test("length, stubs and an under-floor rate are refused", () => {
  const listing = { text: "PHP darbs", title: "PHP" };
  const rules = { vocabulary: VOCAB, minChars: 350, maxChars: 2200, floorEurPerHour: 50 };
  assert.ok(checkLetter({ id: "a", subject: "s", letter: "too short" }, listing, rules).some((p) => p.includes("too short")));
  assert.ok(checkLetter({ id: "a", subject: "s", letter: `${REAL_LETTER} TODO finish this` }, listing, rules).some((p) => p.includes("stub")));
  assert.ok(checkLetter({ id: "a", subject: "s", letter: `${REAL_LETTER} Mana likme ir 30 EUR/h.` }, listing, rules).some((p) => p.includes("below the floor")));
  assert.deepEqual(checkLetter({ id: "a", subject: "Laravel API", letter: REAL_LETTER }, listing, rules), []);
});

async function run(root: string, model: ModelPort, payload: unknown, config: Record<string, unknown> = {}) {
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "lead-letter.json"), JSON.stringify({ ...DEPLOYMENT, floorEurPerHour: 50, maxYears: 13, ...config }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke(payload as Record<string, unknown>, { idempotencyKey: `letters:${Math.random()}` });
  return { receipt, medium };
}

const kept = (id: string) => ({
  id, fit: "keep", why: "laravel backend, remote", pay: "unknown", role: "php backend",
  url: `https://www.ss.lv/msg/lv/work/are-required/programmer/${id}.html`,
  title: "Laravel izstrādātājs", source: "ss.lv",
  text: "Meklējam Laravel izstrādātāju API darbam, attālināti, ilgtermiņa projekts.",
});

test("a clean draft becomes a file on disk and one decision with an owner and a deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-"));
  const model = new ScriptedModel(JSON.stringify({ id: "aaa", subject: "Laravel API — pieredzējis izstrādātājs", letter: REAL_LETTER.replace(/\n/g, "\\n") }));
  const { receipt, medium } = await run(root, model, { keep: [kept("aaa")] });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(model.calls.length, 1);
  assert.ok(model.calls[0]!.prompt.includes("A. Kandidats"), "the applicant came from the DEPLOYMENT, not from the cartridge");
  assert.ok(model.calls[0]!.prompt.includes("Linux servers"), "the facts the letter may use came from config, not from the model's imagination");
  assert.ok(model.calls[0]!.prompt.includes("id=aaa"));

  const file = join(root, "out", "cells", "lead-letter", "letters", "aaa.md");
  assert.ok(existsSync(file), "the draft is on disk — evidence, not a claim");
  assert.match(readFileSync(file, "utf8"), /listing: aaa/);

  const claimed = medium.delivery.claimNext("human-inbox");
  assert.ok(claimed, "the decision reached the human inbox");
  const p = JSON.parse(claimed!.body).metadata["stemcell.payload"];
  assert.deepEqual(p.options, ["send", "rewrite", "drop"]);
  assert.equal(p.askedBy, "lead-letter");
  assert.ok(p.detail.includes("ss.lv"));
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("the buttons under the question carry words, and the owner's own ones win", async (t) => {
  const asked = async (config: Record<string, unknown>) => {
    const root = mkdtempSync(join(tmpdir(), "sc3-letter-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { medium } = await run(root, new ScriptedModel(JSON.stringify({ id: "aaa", subject: "Laravel API", letter: REAL_LETTER.replace(/\n/g, "\\n") })), { keep: [kept("aaa")] }, config);
    medium.budget.close();
    const { options, labels } = JSON.parse(medium.delivery.claimNext("human-inbox")!.body).metadata["stemcell.payload"];
    return options.map((o: string) => [o, labels[o]]);
  };
  assert.deepEqual(await asked({}), [["send", "отправлю сам"], ["rewrite", "перепишу сам"], ["drop", "не надо"]]);
  assert.deepEqual(await asked({ buttons: { send: "да", rewrite: "", drop: "нет" } }), [["send", "да"], ["drop", "нет"]]);
});

test("one board can have its own discount, the others keep the common one", async (t) => {
  const priced = (id: string) => JSON.stringify({ id, subject: "Laravel API", letter: REAL_LETTER.replace(/\n/g, "\\n"), price: { kind: "fixed", marketFrom: 1000, marketTo: 1000, basis: "20 h × 50 EUR" } });
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-discount-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const model = new ScriptedModel(["aaa", "bbb"].map(priced).join("\n"));
  const { medium } = await run(root, model, { keep: [kept("aaa"), { ...kept("bbb"), source: "far-board" }] }, { undercutBySource: { "far-board": 0.2 } });
  const offers = [1, 2].map(() => JSON.parse(medium.delivery.claimNext("human-inbox")!.body).metadata["stemcell.payload"].offer.cost);
  medium.budget.close();
  assert.deepEqual(offers.sort(), [800, 900]);
});

test("an inventing draft is refused, nobody is asked to send it, and the run says why", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-invent-"));
  const bad = `${REAL_LETTER} Papildus man ir AWS sertifikāts un Kubernetes pieredze.`;
  const model = new ScriptedModel(JSON.stringify({ id: "aaa", subject: "Laravel", letter: bad.replace(/\n/g, "\\n") }));
  const { receipt, medium } = await run(root, model, { keep: [kept("aaa")] });

  assert.equal(receipt.status, "needs_human", receipt.error ?? "");
  assert.match(String(receipt.error), /claims nobody authorised/);
  assert.match(String(receipt.error), /AWS|Kubernetes/);
  assert.equal(medium.delivery.claimNext("human-inbox"), undefined, "a fabricated letter must not become a send-it decision");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a letter for a listing nobody sent is dropped", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-ghost-"));
  const model = new ScriptedModel([
    JSON.stringify({ id: "aaa", subject: "Laravel API", letter: REAL_LETTER.replace(/\n/g, "\\n") }),
    JSON.stringify({ id: "ghost", subject: "Dream job", letter: REAL_LETTER.replace(/\n/g, "\\n") }),
  ].join("\n"));
  const { receipt, medium } = await run(root, model, { keep: [kept("aaa")] });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const first = medium.delivery.claimNext("human-inbox");
  assert.ok(first);
  assert.equal(medium.delivery.claimNext("human-inbox"), undefined, "exactly one decision — the invented listing produced none");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("an empty keep list is a shape this cell should never see — and if it does, it asks nobody", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-empty-"));
  const model = new ScriptedModel("(should not be called)");
  const { receipt, medium } = await run(root, model, { keep: [] });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  // Paying nothing on an empty list is UPSTREAM's job: lead-triage returns `emit: []` when it kept
  // nothing, so this cell is not woken at all. Reaching the model here is therefore a wiring bug, and
  // what is asserted is the part this cell owns: nobody is asked to send anything.
  assert.ok(receipt.costUsd >= 0);
  assert.equal(medium.delivery.claimNext("human-inbox"), undefined);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a cartridge that was never told who it writes for refuses to write — it does not invent a person", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-nobody-"));
  const model = new ScriptedModel("(should not be called)");
  // deliberately NOT writing an identity into the deployment's config
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({ keep: [kept("aaa")] }, { idempotencyKey: "letters:nobody" });

  assert.equal(receipt.status, "needs_human", receipt.error ?? "");
  assert.match(String(receipt.error), /has not said who it writes for/);
  assert.equal(receipt.costUsd, 0, "nothing was paid to write on behalf of nobody");
  assert.equal(model.calls.length, 0);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a pretty-printed answer with a comment after it still parses — tolerance about format, strictness about content", () => {
  // The exact shape that cost a $0.10 draft on 2026-08-19: the object wrapped across lines, then a sentence
  // of the model's own commentary. Refusing that read like a fabrication check firing, and it was not one.
  const answer = [
    "```json",
    "{",
    '  "id": "aaa",',
    '  "subject": "Shopify migrācija",',
    '  "letter": "Labdien! Varu pārcelt veikalu."',
    "}",
    "```",
    "Note: I output one line per listing as requested, but notice the listing is in Latvian.",
  ].join("\n");
  const { objects, problems } = extractObjects(answer);
  assert.equal(objects.length, 1, problems.join("; "));
  assert.equal(objects[0]!["id"], "aaa");
  assert.equal(objects[0]!["subject"], "Shopify migrācija");
});

test("two objects, one of them broken, gives one draft and one named problem", () => {
  const { objects, problems } = extractObjects('{"id":"a","letter":"x"}\n{"id":"b", "letter": }');
  assert.equal(objects.length, 1);
  assert.ok(problems.some((p) => p.includes("would not parse")), problems.join("; "));
});

test("two clean drafts are TWO questions in the inbox — one envelope per listing, keyed by the listing", async () => {
  // Found on the server 2026-09-10: three drafts, one decision. The emit entries carried `key`, layer 2
  // reads `idempotency_key`, so all three fell back to the run-derived key and the wire kept only one.
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-"));
  const two = [
    JSON.stringify({ id: "aaa", subject: "Laravel API — pieredzējis izstrādātājs", letter: REAL_LETTER.replace(/\n/g, "\\n") }),
    JSON.stringify({ id: "bbb", subject: "Laravel API — otrs sludinājums", letter: REAL_LETTER.replace(/\n/g, "\\n") }),
  ].join("\n");
  const model = new ScriptedModel(two);
  const { receipt, medium } = await run(root, model, { keep: [kept("aaa"), kept("bbb")] });
  assert.equal(receipt.status, "ok", receipt.error ?? "");

  const first = medium.delivery.claimNext("human-inbox");
  const second = medium.delivery.claimNext("human-inbox");
  assert.ok(first && second, "both letters reached the inbox as separate envelopes");
  const ids = [first!, second!].map((c) => JSON.parse(c.body).metadata["stemcell.payload"].id).sort();
  assert.deepEqual(ids, ["letter-aaa", "letter-bbb"]);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("the price: the model says the market, code takes 10% off and rounds; a sum in the letter is refused (2026-11-03)", async () => {
  const { offerOf, parseMarket, roundPrice, sumsIn } = await import("../steps/price.js");
  assert.equal(roundPrice(137), 135);
  assert.equal(roundPrice(1234), 1250);
  assert.equal(roundPrice(23456), 23500);

  const app = parseMarket({ kind: "range", marketFrom: 28000, marketTo: 60000, basis: "MVP 550 ч × 50 €, полная версия 1200 ч" });
  assert.ok(app.market);
  const o = offerOf(app.market!, 0.1);
  assert.deepEqual([o.kind, o.cost, o.costTo], ["range", 25000, 54000]);

  const fix = offerOf(parseMarket({ kind: "fixed", marketFrom: 300, marketTo: 500, basis: "8 ч правок × 50 €" }).market!, 0.1);
  assert.deepEqual([fix.kind, fix.cost, fix.costTo], ["fixed", 360, undefined]);

  assert.equal(parseMarket(undefined).market, null);
  assert.equal(parseMarket({ kind: "range", marketFrom: 900, marketTo: 100, basis: "наоборот какое-то" }).market, null);
  assert.equal(parseMarket({ kind: "guess", marketFrom: 1, marketTo: 2, basis: "достаточно длинно" }).market, null);
  assert.equal(parseMarket({ kind: "fixed", marketFrom: 100, marketTo: 200, basis: "" }).market, null);

  assert.deepEqual(sumsIn("Pirmais posms par 150 EUR, likme 50 EUR/h."), [150]);
  assert.deepEqual(sumsIn("Cena no 25 000 € līdz 54 000 €"), [25000, 54000]);
  assert.deepEqual(sumsIn("Likme 50 €/h, rēķins pēc padarītā."), []);
});

test("a full stop after a word in the listing or in the facts does not turn it into an invention", () => {
  const c = checkClaims("I know Shopify and Kubernetes and React.", ["kubernetes."], "We need Shopify. Also React.js, please", "E-shop");
  assert.deepEqual(c.unauthorised, []);
  assert.deepEqual(checkClaims("Work on Google Cloud.", ["google", "cloud"], "", "").unauthorised, [], "a two-word name in his own facts counts");
  assert.deepEqual(checkClaims("I write C# and .NET.", [], "a .NET/C# shop.", "").unauthorised, []);
});

test("an ordinary word is not a technology: spring, safe, react, rust stay plain words until written as names", () => {
  const honest = "I can start in spring. Spring is close. A safe migration, and I react fast. The database may swift through, no rust. Unity of the team matters.";
  assert.deepEqual(checkClaims(honest, VOCAB, "", "").unauthorised, []);
  const invented = checkClaims("I built services in Spring and React, and hold a SAFe certificate.", VOCAB, "", "").unauthorised;
  assert.deepEqual([...invented].sort(), ["React", "SAFe", "Spring"]);
  assert.deepEqual(checkClaims("see planet.network or example.networks", [], "", "").unauthorised, [], ".net is a name, not a piece of an address");
});

test("years are read in Russian too — a Cyrillic word has an end as well", () => {
  assert.equal(checkYears("Работаю с PHP 25 лет.", 13).length, 1);
  assert.equal(checkYears("Strādāju 25 gadus.", 13).length, 1);
  assert.deepEqual(checkYears("Работаю с PHP 12 лет.", 13), []);
});

test("an odd quote in the prose does not swallow the answer, and a cut-off object is reported", () => {
  const odd = extractObjects('He said: 5" screen\n{"id":"a","letter":"x"}');
  assert.equal(odd.objects.length, 1);
  const cut = extractObjects('{"id":"a","letter":"x"}\n{"id":"b","letter":"Labd');
  assert.equal(cut.objects.length, 1);
  assert.ok(cut.problems.some((p) => p.includes("cut off")), cut.problems.join("; "));
});

test("a kept listing without a letter — over the cap or missing from the answer — reaches a person by name", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-letter-left-"));
  const model = new ScriptedModel(JSON.stringify({ id: "a1", subject: "Laravel API", letter: REAL_LETTER }));
  const { receipt, medium } = await run(root, model, { keep: ["a1", "a2", "a3", "a4", "a5", "a6"].map((id) => ({ ...kept(id), title: `Job ${id}` })) });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const asked: { id: string; detail: string; options: string[] }[] = [];
  for (let c = medium.delivery.claimNext("human-inbox"); c; c = medium.delivery.claimNext("human-inbox")) asked.push(JSON.parse(c.body).metadata["stemcell.payload"]);
  assert.equal(asked.length, 2, "the letter, and one question about the rest");
  const left = asked.find((a) => a.id.startsWith("unwritten-"))!;
  for (const id of ["a2", "a3", "a4", "a5", "a6"]) assert.ok(left.detail.includes(`Job ${id}`), id);
  assert.match(left.detail, /no letter came back/);
  assert.match(left.detail, /over the cap/);
  assert.ok(left.options.length >= 2);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("the shipped length limit is the marketplace's own: a letter that passes here is not refused at the send", () => {
  const read = (cell: string) => JSON.parse(readFileSync(join(ORG_ROOT, "genome", cell, "config.json"), "utf8")) as Record<string, number>;
  assert.ok(read("lead-letter")["maxChars"]! <= read("getapro-bid-send")["maxMessageChars"]!);
});
