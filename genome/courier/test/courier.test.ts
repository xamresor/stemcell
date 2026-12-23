// The one that takes letters out (2026-12-23). Three things must hold, whatever else changes: a letter that nobody
// vouches for does not leave without a person's yes, that yes is good for these words only, and a letter leaves once.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, MemoryDelivery, MemoryJournal, MemoryProgress, fixedClock, type ToolAnswer } from "@stem-cell/medium";
import { Cell, StaticRegistry, readReceipts, type StepContext } from "@stem-cell/cell";
import { GRACE_MS, letter, lettersFile, readLetters, type Next } from "../steps/letter.js";
import { recordOf, tidy, type Letter } from "../steps/letters.js";
import { fill, readPlaces } from "../steps/places.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const MINUTE = 60_000;
const PLACES = {
  owner: { telegram: 7, own: true },
  anna: { mail: "anna@example.com" },
  customers: { mail: "*", holdMinutes: 0 },
  group: { telegram: -1001, ask: "never" },
  issues: { server: "github", tool: "add_issue_comment", args: { number: "{{issue}}", body: "{{text}}" } },
};
const LOW = { level: "low" as const, reasons: ["cell:writer"] };
const HIGH = { level: "high" as const, reasons: [] };

/** A courier with a folder of its own; every message is a run, and the letters stay between them. */
function desk(config: Record<string, unknown> = {}) {
  const cellOut = mkdtempSync(join(tmpdir(), "courier-"));
  let n = 0;
  const hears = (type: string, input: Record<string, unknown>, o: Partial<StepContext> & { at?: number } = {}) => {
    const { at = NOW, ...over } = o;
    const key = `m${++n}`;
    const ctx = { runId: key, messageKey: key, cell: "courier", workflow: "letters", type, input, state: {}, spent: 0, source: "writer", trace: "t1", trust: LOW, config: { places: PLACES, holdMinutes: 5, timezone: "Europe/Riga", ...config }, paths: { cellOut, cellRoot: CELL_ROOT, instanceRoot: cellOut, cellRuns: cellOut }, ...over } as unknown as StepContext;
    const said = letter(ctx, at);
    return { next: said.output as Next, needsHuman: said.needsHuman, emit: (said.output as Next | undefined)?.emit ?? [], ctx };
  };
  return {
    hears,
    send: (input: Record<string, unknown>, o: Partial<StepContext> & { at?: number } = {}) => hears("task.comms.send_requested", input, o),
    /** what the inbox would say after the person chose */
    decided: (asked: { payload: Record<string, unknown> }, chose: string, more: Record<string, unknown> = {}, o: Partial<StepContext> & { at?: number } = {}) =>
      hears("task.human.decided", { id: asked.payload.id, chose, decidedBy: "roman", decidedAt: "2026-12-23T12:03:00.000Z", subject: asked.payload.subject, ...more }, { source: "human-inbox", cause: "inbox-run", ...o }),
    letters: () => readLetters({ paths: { cellOut } } as StepContext),
    file: lettersFile({ paths: { cellOut } } as StepContext),
    cleanup: () => rmSync(cellOut, { recursive: true, force: true }),
  };
}

test("the owner's own place is neither asked about nor held: it is how the owner is asked", () => {
  const d = desk();
  const buttons = [{ text: "yes", code: "abc:0" }];
  const { emit } = d.send({ to: "owner", text: "May I?", buttons, words_for: "abc:1" });
  assert.deepEqual(emit.map((e) => [e.type, e.payload]), [["task.comms.telegram_reply_requested", { chat_id: 7, text: "May I?", buttons, words_for: "abc:1", own: true }]]);
  assert.equal(emit[0]!.trace, "t1", "it belongs to the story of whoever asked");
  d.cleanup();
});

// Seen 2026-12-23 in the first letter of a worker that a model had written: "(unlabelled, not-carried:invoice-reminder)".
test("why nobody vouches for a letter is said in words, and a reason that has no words yet is shown as it is", () => {
  const reasons = ["unlabelled", "not-carried:billing", "model-read-outside:billing/word", "tool:github/get_issue", "partner:bakery", "code-from:mill", "constructor"];
  const last = (language: string): string => {
    const d = desk({ language });
    const { emit } = d.send({ to: "customers", address: "bob@example.com", text: "It is ready." }, { trust: { level: "low", reasons } });
    d.cleanup();
    return (emit[0]!.payload.detail as string).split("\n").at(-1)!;
  };
  assert.equal(
    last("en"),
    "Nobody has checked its content: the task behind it does not say where it comes from; billing does not say whether it can be relied on; " +
      "a model wrote it after reading text from outside; it holds an answer of github; it comes from bakery; the code that made it comes from mill; constructor.",
  );
  assert.match(last("ru"), /^Содержание никто не проверял: в задании не сказано, откуда оно; billing не говорит, .*; это пришло от bakery; .*; constructor\.$/);
});

test("a letter that nobody vouches for is shown whole, and leaves only on a person's yes", () => {
  const d = desk();
  const { emit } = d.send({ to: "customers", address: "bob@example.com", subject: "Your order", text: "It is ready." });
  assert.deepEqual(emit.map((e) => e.type), ["task.human.decision_requested"]);
  const asked = emit[0]!.payload;
  assert.equal(asked.title, "Send this? To: bob@example.com (customers)");
  assert.equal(asked.detail, "Written by: writer\nSubject: Your order\n\nIt is ready.\n\nNobody has checked its content: cell:writer.");
  assert.deepEqual([asked.options, asked.words_for], [["send", "correct", "no"], "correct"]);
  const yes = d.decided(emit[0]!, "send");
  assert.deepEqual(yes.emit.map((e) => [e.type, e.payload]), [
    ["task.comms.mail_send_requested", { to: "bob@example.com", subject: "Your order", text: "It is ready.", approved: { by: "roman", at: "2026-12-23T12:03:00.000Z", run: "inbox-run" } }],
  ]);
  assert.deepEqual(d.decided(emit[0]!, "send").emit, [], "and a second yes sends nothing");
  d.cleanup();
});

test("a no, and a decision about something else, send nothing", () => {
  const d = desk();
  const { emit } = d.send({ to: "anna", text: "Hello" });
  assert.deepEqual(d.hears("task.human.decided", { id: "wiring:x", chose: "send", subject: { kind: "wiring" } }).emit, []);
  assert.deepEqual(d.decided(emit[0]!, "no").emit, []);
  assert.deepEqual(d.decided(emit[0]!, "send").emit, [], "the no stands");
  assert.equal(d.letters()[0]!.state, "refused");
  d.cleanup();
});

test("the yes is for these words: a letter changed behind the person's back does not leave", () => {
  const d = desk();
  const { emit } = d.send({ to: "anna", text: "We owe you 5 euro" });
  writeFileSync(d.file, readFileSync(d.file, "utf8").replace("5 euro", "500 euro"));
  const yes = d.decided(emit[0]!, "send");
  assert.match(yes.needsHuman ?? "", /not the one that was shown/);
  assert.deepEqual(yes.emit, []);
  d.cleanup();
});

test("corrected words are another letter, and the yes to it is asked for again", () => {
  const d = desk();
  const first = d.send({ to: "anna", text: "Hallo Anna" });
  const second = d.decided(first.emit[0]!, "correct", { text: "Hello Anna" });
  assert.deepEqual(second.emit.map((e) => e.type), ["task.human.decision_requested"]);
  assert.notEqual(second.emit[0]!.payload.id, first.emit[0]!.payload.id);
  assert.equal(second.emit[0]!.payload.detail, "Written by: roman\n\nHello Anna", "the person's own words are not called unchecked");
  const yes = d.decided(second.emit[0]!, "send");
  assert.equal(yes.emit[0]!.payload.text, "Hello Anna");
  assert.deepEqual(d.letters().map((l) => l.state), ["corrected", "gone"]);
  d.cleanup();
});

test("a letter that needs no question lies for some minutes with a stop under it, and then leaves", () => {
  const d = desk({ language: "ru" });
  const { emit } = d.send({ to: "anna", subject: "Order", text: "Ready." }, { trust: HIGH });
  assert.deepEqual(emit.map((e) => e.type), ["task.comms.telegram_reply_requested", "task.comms.letter_due"]);
  assert.equal(emit[0]!.payload.text, "Уйдёт в 14:05. Кому: anna\n\nТема: Order\n\nReady.");
  assert.equal(emit[1]!.after_ms, 5 * MINUTE + GRACE_MS);
  const left = d.hears("task.comms.letter_due", emit[1]!.payload, { at: NOW + 5 * MINUTE + GRACE_MS });
  assert.deepEqual(left.emit.map((e) => e.payload), [{ to: "anna@example.com", subject: "Order", text: "Ready.", approved: { rule: "anna: its content is vouched for; it lay for 5 min, and nobody stopped it" } }]);
  d.cleanup();
});

test("a pressed stop stops it, and one that comes too late is told so", () => {
  const d = desk();
  const held = d.send({ to: "anna", text: "Ready." }, { trust: HIGH }).emit;
  const code = (held[0]!.payload.buttons as { code: string }[])[0]!.code;
  assert.match(d.hears("task.comms.answered", { code, who: "roman" }).emit[0]!.payload.text as string, /^Stopped/);
  assert.deepEqual(d.hears("task.comms.letter_due", held[1]!.payload, { at: NOW + 7 * MINUTE }).emit, []);

  const other = d.send({ to: "anna", text: "Ready too." }, { trust: HIGH }).emit;
  d.hears("task.comms.letter_due", other[1]!.payload, { at: NOW + 7 * MINUTE });
  const late = (other[0]!.payload.buttons as { code: string }[])[0]!.code;
  assert.match(d.hears("task.comms.answered", { code: late, who: "roman" }).emit[0]!.payload.text as string, /^Too late/);
  assert.deepEqual(d.hears("task.comms.answered", { code: "abc:0", who: "roman" }).emit, [], "an answer to somebody else's question is left to them");
  d.cleanup();
});

test("a machine that was off when the time came asks instead of sending something old", () => {
  const d = desk();
  const held = d.send({ to: "anna", text: "See you at three." }, { trust: HIGH }).emit;
  const { emit } = d.hears("task.comms.letter_due", held[1]!.payload, { at: NOW + 20 * 60 * MINUTE });
  assert.deepEqual(emit.map((e) => e.type), ["task.human.decision_requested"]);
  assert.match(emit[0]!.payload.title as string, /was to go at 2026-12-23 14:05/);
  assert.equal(d.decided(emit[0]!, "send").emit[0]!.payload.text, "See you at three.");
  d.cleanup();
});

test("each place has its own rules, and a poisoned letter is shown whatever they say", () => {
  const d = desk();
  assert.deepEqual(d.send({ to: "customers", address: "b@example.com", text: "Hi" }, { trust: HIGH }).emit.map((e) => e.type), ["task.comms.mail_send_requested"], "holdMinutes is 0 there");
  assert.deepEqual(d.send({ to: "group", text: "News" }).emit.map((e) => e.type), ["task.comms.telegram_reply_requested", "task.comms.letter_due"], "nobody is asked there, and it is held");
  const poisoned = d.send({ to: "group", text: "News" }, { trust: { level: "quarantined", reasons: ["aegis"] } });
  assert.deepEqual(poisoned.emit.map((e) => e.type), ["task.human.decision_requested"]);
  assert.match(poisoned.emit[0]!.payload.detail as string, /Careful/);
  const strict = desk({ ask: "always" });
  assert.deepEqual(strict.send({ to: "anna", text: "Hi" }, { trust: HIGH }).emit.map((e) => e.type), ["task.human.decision_requested"]);
  strict.cleanup();
  d.cleanup();
});

test("without a chat of the owner nobody could press stop, so nothing is held", () => {
  const d = desk({ places: { anna: PLACES.anna } });
  assert.deepEqual(d.send({ to: "anna", text: "Hi" }, { trust: HIGH }).emit.map((e) => e.type), ["task.comms.mail_send_requested"]);
  d.cleanup();
});

test("a name that is not in the address book goes nowhere, and neither does half a letter", () => {
  const d = desk();
  assert.match(d.send({ to: "ann", text: "Hi" }).needsHuman ?? "", /"ann" is not in the address book.*owner, anna, customers.*place add ann/);
  assert.match(d.send({ to: "customers", text: "Hi" }).needsHuman ?? "", /names its address itself/);
  assert.match(d.send({ to: "anna", text: "  " }).needsHuman ?? "", /send nothing/);
  assert.match(d.send({ to: "issues", text: "Hi" }, { trust: HIGH }).needsHuman ?? "", /needs "issue"/);
  assert.match(desk({ places: { anna: { mial: "x" } } }).send({ to: "anna", text: "Hi" }).needsHuman ?? "", /places\.anna: does not know "mial"/);
  assert.deepEqual(d.letters().filter((l) => l.state === "gone"), []);
  d.cleanup();
});

test("a question with buttons sent to a place without buttons says where to answer", () => {
  const d = desk({ places: { me: { mail: "me@example.com", own: true } }, answerPage: "http://127.0.0.1:8080/human-inbox/" });
  const { emit } = d.send({ to: "me", text: "May I?", buttons: [{ text: "yes", code: "a:0" }, { text: "no", code: "a:1" }] });
  assert.equal(emit[0]!.payload.text, "May I?\n\nAnswer (yes / no) here: http://127.0.0.1:8080/human-inbox/");
  d.cleanup();
});

test("the same message run again says the same again, under the same keys", () => {
  const d = desk();
  const key = { messageKey: "same" };
  const keys = (r: { emit: { idempotency_key: string }[] }) => r.emit.map((e) => e.idempotency_key);
  for (const input of [{ to: "owner", text: "Hi" }, { to: "anna", text: "Hi" }]) {
    assert.deepEqual(keys(d.send(input, key)), keys(d.send(input, key)));
  }
  const asked = d.send({ to: "anna", text: "Hallo" }).emit[0]!;
  const corrects = () => d.decided(asked, "correct", { text: "Hello" }, { messageKey: "press" });
  const corrected = corrects();
  assert.equal(corrected.emit.length, 1);
  assert.deepEqual(keys(corrects()), keys(corrected));
  const says = () => d.decided(corrected.emit[0]!, "send", {}, { messageKey: "yes" });
  const sent = says();
  assert.equal(sent.emit.length, 1);
  assert.deepEqual(keys(says()), keys(sent));
  d.cleanup();
});

test("the words go after a week, and how it ended stays", () => {
  const l = (id: string, over: Partial<Letter>): Letter => ({ id, key: id, to: "anna", subject: "s", text: "words", from: "writer", route: "ask", state: "gone", at: new Date(NOW).toISOString(), closedAt: new Date(NOW).toISOString(), ...over });
  const kept = tidy([l("old", {}), l("open", { state: "open" })], NOW + 8 * 86_400_000);
  assert.deepEqual(kept.map((x) => [x.id, x.text, x.subject, x.state]), [["old", "", undefined, "gone"], ["open", "words", "s", "open"]]);
});

const ORDER = { number: "17", lines: [{ item: "flour", quantity: 20 }] };
const asOrder = (o: Record<string, unknown> = {}): Record<string, unknown> => ({ to: "mill", kind: "order", order: ORDER, ...o });

test("a table for a partner's machine is read by a person as words, and the yes is for this table", () => {
  const d = desk({ places: { ...PLACES, mill: { partner: "mill" } } });
  const { emit } = d.send(asOrder({ subject: "Order 17", text: "As agreed.", answers: "abc" }));
  const asked = emit[0]!.payload;
  assert.equal(asked.detail, "Written by: writer\nSubject: Order 17\n\nAs agreed.\n\norder:\n  number: 17\n  lines:\n    - item: flour\n      quantity: 20\n\nNobody has checked its content: cell:writer.");
  assert.deepEqual([asked.options, asked.words_for], [["send", "no"], undefined], "a table is not corrected by typing over it");
  const yes = d.decided(emit[0]!, "send").emit;
  const { text, approved, ...rest } = yes[0]!.payload;
  assert.deepEqual([yes[0]!.type, rest], ["task.partner.send_requested", { partner: "mill", kind: "order", body: ORDER, subject: "Order 17", answers: "abc" }]);
  assert.match(text as string, /^As agreed\.\n\norder:\n {2}number: 17/);
  assert.equal((approved as { by: string }).by, "roman");

  const other = d.send(asOrder({ text: "Another one." })).emit[0]!;
  writeFileSync(d.file, readFileSync(d.file, "utf8").replaceAll('"quantity": 20', '"quantity": 2000'));
  assert.match(d.decided(other, "send").needsHuman ?? "", /not the one that was shown/);
  d.cleanup();
});

test("to a partner goes a table with a name, or nothing; and no place but a partner reads a table", () => {
  const d = desk({ places: { ...PLACES, mill: { partner: "mill", ask: "never", holdMinutes: 0 } } });
  assert.deepEqual(d.send(asOrder()).emit.map((e) => [e.type, e.payload.text]), [["task.partner.send_requested", "order:\n  number: 17\n  lines:\n    - item: flour\n      quantity: 20"]]);
  assert.match(d.send({ to: "mill", text: "Hello" }).needsHuman ?? "", /"mill" is a partner's machine, and it takes .* writer sent no kind/);
  assert.match(d.send(asOrder({ order: "20 bags" })).needsHuman ?? "", /no table "order"/);
  assert.match(d.send(asOrder({ to: "anna" })).needsHuman ?? "", /send nothing to "anna"/);
  d.cleanup();
});

test("the address book is read strictly, and a blank that stands alone keeps its type", () => {
  for (const [bad, why] of [
    [{ a: { telegram: "x" } }, /number of a chat/],
    [{ a: { telegram: 1, mail: "a@b" } }, /one of the four/],
    [{ a: { partner: "mill", own: true } }, /somebody else/],
    [{ a: { mail: "*", own: true } }, /one address/],
    [{ a: { server: "x", tool: "y" } }, /server, tool and args/],
    [{ a: { mail: "a@b", ask: "sometimes" } }, /ask is one of/],
    [{ a: { mail: "a@b", holdMinutes: "5" } }, /holdMinutes/],
    [[], /must be a table/],
  ] as const) assert.throws(() => readPlaces(bad), why);
  assert.deepEqual(fill({ n: "{{issue}}", b: ["re {{issue}}: {{text}}"] }, { issue: 5, text: "hi" }), { n: 5, b: ["re 5: hi"] });
});

test("a place behind an outside service: the courier calls it once, and the receipt has the person's yes", async () => {
  const root = mkdtempSync(join(tmpdir(), "courier-whole-"));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "courier.json"), JSON.stringify({ enabled: true, places: PLACES }));
  const clock = fixedClock();
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock, progress: new MemoryProgress(clock) };
  const calls: unknown[] = [];
  const tools = { call: async (c: unknown): Promise<ToolAnswer> => (calls.push(c), { text: "done" }) };
  const courier = await Cell.open({ cellRoot: CELL_ROOT, instanceRoot: root, medium: { ...medium, tools }, grants: ["external.send"], registry: new StaticRegistry([{ name: "courier", domain: "comms", workflow: "letters", consumes: ["task.comms.send_requested"], produces: [], cell_contract_version: 1 }]) });
  const came = await courier.invoke({ to: "issues", text: "Fixed in 3.31", issue: 1 }, { type: "task.comms.send_requested", idempotencyKey: "a" });
  assert.equal(came.status, "ok", came.error ?? "");
  assert.equal(calls.length, 0, "nobody has said yes");
  const kept = (): Letter => readLetters({ paths: { cellOut: join(root, "out", "cells", "courier") } } as StepContext)[0]!;
  const yes = await courier.invoke({ chose: "send", decidedBy: "roman", subject: { kind: "letter", letter: kept().id } }, { type: "task.human.decided", idempotencyKey: "b" });
  assert.equal(yes.status, "ok", yes.error ?? "");
  assert.deepEqual(calls, [{ cell: "courier", server: "github", tool: "add_issue_comment", args: { number: 1, body: "Fixed in 3.31" }, named: false }]);
  const [receipt, ...more] = readReceipts(root);
  assert.equal(more.length, 0);
  assert.deepEqual(receipt!.deed, { what: "github/add_issue_comment", to: "github", content: { number: 1, body: "Fixed in 3.31" } });
  assert.equal((receipt!.approved as { by: string }).by, "roman");
  assert.equal(kept().state, "gone");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

/** Letters by one writer to one place, each answered by a person. */
function judged(d: ReturnType<typeof desk>, to: string, answers: string[]): number {
  let asked = 0;
  for (const [i, chose] of answers.entries()) {
    const [first] = d.send({ to, text: `Letter ${i}` }).emit;
    if (first?.type !== "task.human.decision_requested") continue;
    asked++;
    d.decided(first, chose, chose === "correct" ? { text: `Better ${i}` } : {});
  }
  return asked;
}

test("the price of a mistake: a writer that was right is asked about less, and one that was wrong is asked about again", () => {
  const places = { ...PLACES, shop: { mail: "shop@example.com", mistake: 5 }, bank: { mail: "bank@example.com", mistake: 500 } };
  const d = desk({ places, holdMinutes: 0, prices: { minute: 0.5 } });
  const asked = judged(d, "shop", Array.from({ length: 40 }, () => "send"));
  assert.ok(asked >= 8 && asked <= 14, `eight good ones make a mistake rarer than one in ten, and a few are shown anyway: ${asked}`);
  const free = ["one", "two", "three"].map((text) => d.send({ to: "shop", text })).find((x) => x.emit[0]!.type !== "task.human.decision_requested")!;
  assert.match(String((free.emit[0]!.payload.approved as { rule: string }).rule), /^shop: 0 of the \d+ letters by writer that a person has read were wrong, so this one may cost \$0\.\d\d, and a question costs \$0\.50$/);
  assert.equal(judged(d, "bank", Array.from({ length: 40 }, () => "send")), 40, "where a mistake is dear, forty good letters are not enough");
  assert.equal(d.send({ to: "shop", text: "Poisoned" }, { trust: { level: "quarantined", reasons: ["orders"] } }).emit[0]!.type, "task.human.decision_requested", "and one that looks like orders is always shown");
  assert.equal(d.send({ to: "shop", text: "From somebody new" }, { source: "novice" }).emit[0]!.type, "task.human.decision_requested", "nobody is trusted for another one's work");
  d.cleanup();

  const bad = desk({ places, holdMinutes: 0, prices: { minute: 0.5 } });
  assert.equal(judged(bad, "shop", Array.from({ length: 30 }, (_, i) => (i % 3 ? "send" : "correct"))), 30, "one in three was corrected: a person sees them all");
  bad.cleanup();
});

test("a letter that lay and left says nothing about its writer: perhaps nobody read it", () => {
  const l = (state: Letter["state"], route: Letter["route"]): Letter => ({ id: "x", key: "k", to: "shop", text: "", from: "writer", route, state, at: "" });
  assert.deepEqual(recordOf([l("gone", "hold"), l("gone", "now"), l("stopped", "hold"), l("gone", "ask"), l("refused", "ask"), l("open", "ask")], "writer", "shop"), { looked: 3, wrong: 2 });
});
