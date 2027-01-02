// The desk, argued with as pure functions over its store: what goes out for each inlet, and what the owner's
// presses turn into. No wire, no Telegram.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest, type StepContext } from "@stem-cell/cell";
import { commandOf, costOf, emptyStore, statusText } from "../steps/desk.js";
import { desk } from "../steps/desk-step.js";
// @ts-expect-error the inbox is written in plain JavaScript
import { meant } from "../../human-inbox/steps/ask.mjs";
// @ts-expect-error the same
import { decisionFrom } from "../../human-inbox/steps/decisions.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OWNER = 1001;
const NOW = "2026-10-28T09:00:00.000Z";
const ctxOf = (type: string, input: Record<string, unknown>) =>
  ({ type, input, state: {}, config: { ownerChatId: OWNER, timeZone: "Europe/Riga" }, paths: { cellRoot: CELL_ROOT, cellOut: "", cellRuns: "", instanceRoot: "" } }) as unknown as StepContext;

const LETTER = "Pēc būtības tas ir audits.\n1. Fiksēti 150 EUR: pirmais solis.\nJūsu klientu projektiem — 50 EUR/h.";
const DECISION = {
  id: "letter-486562",
  title: "Отклик на «Tehnisko un SEO nepilnību novēršana»",
  detail: "getapro · https://getapro.lv/job/details/486562\nпочему подошло: WordPress labojumi pēc audita.\nоплата по объявлению: unknown",
  askedBy: "lead-letter",
  source: "getapro",
  letter: LETTER,
  subject: { listing: "486562", url: "https://getapro.lv/job/details/486562" },
};

test("the manifest: four inlets, two outlets, no effect of its own, needs its owner", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.produces, ["task.comms.telegram_reply_requested", "task.leads.bid_send_requested"]);
  assert.deepEqual(m.effects, [], "the wire is the gateway's effect; the marketplace is the sender's");
  assert.ok(m.consumes.includes("task.comms.telegram_message"));
});

test("the price is the letter's first stage price, never its hourly rate", () => {
  assert.equal(costOf(LETTER), 150);
  assert.equal(costOf("Likme 50 EUR/h, citādi vienojamies."), null);
  assert.equal(costOf("Pirmais solis 200 € apmērā"), 200);
});

test("commands: send with and without a price, drop, status in any spelling, everything else is help", () => {
  assert.deepEqual(commandOf("/send_486562"), { kind: "send", id: "486562" });
  assert.deepEqual(commandOf("/send_486562_250"), { kind: "send", id: "486562", cost: 250 });
  assert.deepEqual(commandOf("/send_486562@GetAProWatcherBot"), { kind: "send", id: "486562" });
  assert.deepEqual(commandOf("/drop_486562"), { kind: "drop", id: "486562" });
  for (const s of ["статус", "Kakoj status?", "/status", "какой статус"]) assert.equal(commandOf(s).kind, "status", s);
  assert.equal(commandOf("/start").kind, "help");
});

test("a GetaPro letter becomes an offer with /send and /drop, and the owner's /send becomes the imperative", () => {
  const store = emptyStore();
  const offered = desk(ctxOf("task.human.decision_requested", DECISION), store, NOW);
  assert.equal(offered.emit.length, 1);
  const text = String(offered.emit[0]!.payload["text"]);
  assert.equal(offered.emit[0]!.payload["chat_id"], OWNER);
  assert.match(text, /Tehnisko un SEO/);
  assert.match(text, /\/send_486562 — отправить за 150 €/);
  assert.match(text, /\/drop_486562/);
  assert.equal(store.pending["486562"]!.why, "WordPress labojumi pēc audita.");

  const pressed = desk(ctxOf("task.comms.telegram_message", { chat_id: OWNER, text: "/send_486562", update_id: 7 }), store, NOW);
  assert.equal(pressed.emit[0]!.type, "task.leads.bid_send_requested");
  assert.deepEqual(pressed.emit[0]!.payload, { jobId: "486562", cost: 150, message: LETTER, title: "Tehnisko un SEO nepilnību novēršana", url: "https://getapro.lv/job/details/486562" });

  // pressed again while sending: no second imperative
  const twice = desk(ctxOf("task.comms.telegram_message", { chat_id: OWNER, text: "/send_486562", update_id: 8 }), store, NOW);
  assert.equal(twice.emit[0]!.type, "task.comms.telegram_reply_requested");

  const done = desk(ctxOf("task.leads.bid_sent", { jobId: "486562", ok: true, cost: 150, title: "Tehnisko", position: 13, total: 13, url: "u" }), store, NOW);
  assert.match(String(done.emit[0]!.payload["text"]), /✅ Отправила отклик на «Tehnisko» — 150 €, 13-й из 13/);
  assert.equal(store.pending["486562"], undefined);
  assert.equal(store.sent.length, 1);
});

test("a stranger's chat is ignored; a failed send is told and can be pressed again; drop forgets", () => {
  const store = emptyStore();
  desk(ctxOf("task.human.decision_requested", DECISION), store, NOW);
  assert.deepEqual(desk(ctxOf("task.comms.telegram_message", { chat_id: 999, text: "/send_486562" }), store, NOW).emit, []);
  desk(ctxOf("task.comms.telegram_message", { chat_id: OWNER, text: "/send_486562", update_id: 1 }), store, NOW);
  const failed = desk(ctxOf("task.leads.bid_sent", { jobId: "486562", ok: false, why: "the GetaPro session cookie is dead" }), store, NOW);
  assert.match(String(failed.emit[0]!.payload["text"]), /не ушёл: the GetaPro session cookie is dead/);
  assert.equal(store.pending["486562"]!.state, "waiting");
  const dropped = desk(ctxOf("task.comms.telegram_message", { chat_id: OWNER, text: "/drop_486562", update_id: 2 }), store, NOW);
  assert.match(String(dropped.emit[0]!.payload["text"]), /Пропустила/);
  assert.equal(store.pending["486562"], undefined);
});

const QUESTION = { id: "learned:lead-triage/judge:2", title: "Может ли код отвечать вместо модели?", detail: "49 из 50", options: ["on", "trying", "off"], labels: { on: "пусть отвечает", trying: "пусть ещё учится" }, askedBy: "step-switch" };

test("a question that is no offer comes with a button for each answer, and the inbox knows what a press means", () => {
  const { text, buttons } = desk(ctxOf("task.human.decision_requested", QUESTION), emptyStore(), NOW).emit[0]!.payload as { text: string; buttons: { text: string; code: string }[] };
  assert.equal(text, "✋ Может ли код отвечать вместо модели?\n49 из 50");
  assert.deepEqual(buttons.map((b) => b.text), ["пусть отвечает", "пусть ещё учится", "off"]);
  const { decision } = decisionFrom(QUESTION, Date.parse(NOW));
  assert.deepEqual(buttons.map((b) => meant([decision], b.code)?.chose), QUESTION.options);
});

test("a question that the inbox does not take is only shown", () => {
  for (const q of [{ ...QUESTION, id: "" }, { ...QUESTION, options: ["on"] }, { ...QUESTION, options: undefined }]) {
    const { text, buttons } = desk(ctxOf("task.human.decision_requested", q), emptyStore(), NOW).emit[0]!.payload;
    assert.equal(buttons, undefined);
    assert.match(String(text), /это решается в консоли/);
  }
});

test("brief: an order is a few lines without the letter, and the letter is one tap away", () => {
  const brief = (type: string, input: Record<string, unknown>) => { const c = ctxOf(type, input); return { ...c, config: { ...c.config, brief: true } } as StepContext; };
  const offer = { cost: 5750, costTo: 14250 };
  const other = { ...DECISION, id: "letter-fh1", title: "Отклик на «Пульт для стендов»", source: "freelancehunt", subject: { listing: "fh1", url: "https://x.test/1" }, detail: "x\nпочему подошло: Python, удалённо.\nоплата по объявлению: 12000 UAH", options: ["send", "drop"], offer };
  const shown = desk(brief("task.human.decision_requested", other), emptyStore(), NOW).emit[0]!.payload;
  assert.equal(shown["text"], "🛠 Пульт для стендов\nPython, удалённо.\nПлатят: 12000 UAH. Моя цена: 5 750–14 250 €\nhttps://x.test/1");
  assert.equal((shown["buttons"] as unknown[]).length, 2);
  assert.match(String(desk(brief("task.human.decision_requested", QUESTION), emptyStore(), NOW).emit[0]!.payload["text"]), /49 из 50/, "another question keeps its words");

  const store = emptyStore();
  const text = String(desk(brief("task.human.decision_requested", { ...DECISION, offer }), store, NOW).emit[0]!.payload["text"]);
  assert.ok(!text.includes("Pēc būtības"));
  assert.match(text, /Платят: не указано[^]*\/send_486562 [^]*\/letter_486562 [^]*\/drop_486562 /);
  const letter = desk(brief("task.comms.telegram_message", { chat_id: OWNER, text: "/letter_486562", update_id: 9 }), store, NOW).emit[0]!;
  assert.equal(letter.type, "task.comms.telegram_reply_requested");
  assert.ok(String(letter.payload["text"]).includes(LETTER));
});

test("status counts today's jobs on Riga's clock and lists what waits", () => {
  const store = emptyStore();
  desk(ctxOf("task.leads.collected", { source: "getapro", fresh: [{}, {}, {}] }), store, NOW);
  desk(ctxOf("task.human.decision_requested", DECISION), store, NOW);
  const s = statusText(store, NOW, "Europe/Riga");
  assert.match(s, /сегодня найдено: 3/);
  assert.match(s, /11:00/, "09:00 UTC is 11:00 in Riga in late October (EET)");
  assert.match(s, /Ждут решения: 1/);
  const r = desk(ctxOf("task.comms.telegram_message", { chat_id: OWNER, text: "статус", update_id: 3 }), store, NOW);
  assert.match(String(r.emit[0]!.payload["text"]), /Статус GetaPro-бота/);
});

test("an offer with a range: shown with how it was reached, /send sends the range, the owner's numbers replace it (2026-11-03)", async () => {
  const { priceText } = await import("../steps/desk.js");
  assert.equal(priceText(25000, 54000), "25 000–54 000 €");
  assert.equal(priceText(360), "360 €");
  assert.deepEqual(commandOf("/send_488674_20000_45000"), { kind: "send", id: "488674", cost: 20000, costTo: 45000 });

  const store = emptyStore();
  const offer = { kind: "range", cost: 25000, costTo: 54000, marketFrom: 28000, marketTo: 60000, undercut: 0.1, basis: "MVP и полная версия" };
  const shown = desk(ctxOf("task.human.decision_requested", { ...DECISION, subject: { listing: "488674", url: "https://getapro.lv/job/details/488674" }, letter: "Pēc būtības tā ir kluba sistēma.", offer }), store, NOW);
  const text = String((shown.emit[0]!.payload as { text: string }).text);
  assert.match(text, /25 000–54 000 €/);
  assert.match(text, /рынок 28000–60000 € минус 10%/);
  assert.match(text, /\/send_488674_25000_54000/);

  const press = (t: string, u: number) => desk(ctxOf("task.comms.telegram_message", { chat_id: OWNER, text: t, update_id: u }), store, NOW);
  const sent = press("/send_488674", 1).emit[0]!.payload as { cost: number; costTo?: number };
  assert.deepEqual([sent.cost, sent.costTo], [25000, 54000]);

  store.pending["488674"]!.state = "waiting";
  const one = press("/send_488674_30000", 2).emit[0]!.payload as { cost: number; costTo?: number };
  assert.deepEqual([one.cost, one.costTo], [30000, undefined], "one number from the owner is one price, not a new low end");
});

test("through the queue: a send that failed can be pressed again with the same command, and it arrives", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-desk-"));
  const clock = fixedClock(Date.parse(NOW));
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock };
  const registry = new StaticRegistry([
    { name: "tg-desk", domain: "leads", workflow: "tg-desk", consumes: ["task.human.decision_requested", "task.comms.telegram_message", "task.leads.collected", "task.leads.bid_sent"], produces: ["task.comms.telegram_reply_requested", "task.leads.bid_send_requested"], cell_contract_version: 1 },
    { name: "getapro-bid-send", domain: "leads", workflow: "send", consumes: ["task.leads.bid_send_requested"], produces: [], cell_contract_version: 1 },
  ]);
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "tg-desk.json"), JSON.stringify({ enabled: true, ownerChatId: OWNER }));
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: join(CELL_ROOT, "..", ".."), instanceRoot: root, medium, registry });
  const tell = async (type: string, payload: Record<string, unknown>, key: string) => {
    const r = await cell.invoke(payload, { type, idempotencyKey: key });
    assert.equal(r.status, "ok", r.error ?? "");
    return r.emitted.flatMap((e) => e.delivered);
  };
  const press = (update_id: number) => tell("task.comms.telegram_message", { chat_id: OWNER, text: "/send_486562", update_id }, `tg:${update_id}`);

  await tell("task.human.decision_requested", DECISION, "ask:1");
  assert.deepEqual(await press(1), ["getapro-bid-send"]);
  await tell("task.leads.bid_sent", { jobId: "486562", ok: false, why: "the GetaPro session cookie is dead" }, "sent:1");
  assert.deepEqual(await press(2), ["getapro-bid-send"], "the second press is a new request, not a repeat the wire may drop");

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("the same press run twice by the engine asks for the same send again, under the same key", () => {
  // The store is written before the request reaches the wire. A crash in between must not leave the job
  // «sending» with nobody sending it.
  const store = emptyStore();
  desk(ctxOf("task.human.decision_requested", DECISION), store, NOW);
  const press = () => desk(ctxOf("task.comms.telegram_message", { chat_id: OWNER, text: "/send_486562", update_id: 7 }), store, NOW);
  const [one, two] = [press(), press()];
  assert.equal(two.emit[0]!.type, "task.leads.bid_send_requested");
  assert.equal(two.emit[0]!.idempotency_key, one.emit[0]!.idempotency_key);
});

test("a send that names no price is told and listed without one, and status goes on working", () => {
  const store = emptyStore();
  const sent = desk(ctxOf("task.leads.bid_sent", { jobId: "1", ok: true, title: "Site" }), store, NOW);
  assert.match(String(sent.emit[0]!.payload["text"]), /цена не названа/);
  const kept = JSON.parse(JSON.stringify(store)) as typeof store;
  assert.match(statusText(kept, NOW, "Europe/Riga"), /Site — цена не названа/);
});
