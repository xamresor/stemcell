// It learns by watching, says beforehand what the owner will do, asks for one habit at a time, and gives it back when it
// was wrong twice (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, MemoryDelivery, MemoryJournal } from "@stem-cell/medium";
import { Cell, StaticRegistry, payloadOf, type Envelope, type StepContext } from "@stem-cell/cell";
import { learn, record } from "../steps/learn.js";
import { readMemory, type Kept } from "../steps/memory.js";
import { isSample, prove, type Thing } from "../steps/proof.js";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const DAY = 24 * 3_600_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const RULES = { nowMs: NOW, agreeAt: 0.9, leftAfterMs: 7 * DAY };
const iso = (ms: number): string => new Date(ms).toISOString();

/** Ids that are not among the one in twenty, so that every one of these is dealt with. */
let made = 0;
const fresh = (): string => {
  let id: string;
  do id = `t${++made}`;
  while (isSample(id));
  return id;
};
const thing = (daysAgo: number, place: string, more: Partial<Thing> = {}): Thing => ({ id: fresh(), at: iso(NOW - daysAgo * DAY), kinds: ["news@shop.example", "@shop.example"], title: `letter of ${daysAgo} days ago`, place, ...more });
/** One a week, the newest a week old. */
const weekly = (n: number, place: string, more: Partial<Thing> = {}): Thing[] => Array.from({ length: n }, (_, i) => thing(7 * (n - i), place, more));

interface Said { type: string; payload: Record<string, unknown>; idempotency_key: string }
const words = (emit: Said[]): string[] => emit.map((e) => `${e.type.split(".").at(-1)}: ${String(e.payload["title"] ?? e.payload["text"] ?? JSON.stringify((e.payload["items"] as { to: string }[]).map((i) => i.to)))}`);

function desk(t: { after(f: () => void): void }, config: Record<string, unknown> = {}) {
  const cellOut = mkdtempSync(join(tmpdir(), "apprentice-"));
  t.after(() => rmSync(cellOut, { recursive: true, force: true }));
  let [n, nowMs] = [0, NOW];
  const say = (type: string, input: Record<string, unknown>, messageKey = `m${++n}`): Said[] => {
    const r = learn({ type, input, messageKey, runId: `r${n}`, cell: "apprentice", config, state: {}, paths: { cellOut } } as unknown as StepContext, nowMs);
    assert.equal(r.needsHuman, undefined);
    return (r.output as { emit: Said[] }).emit;
  };
  const kept = (): ReturnType<typeof readMemory> => readMemory(cellOut, "mail");
  return {
    kept,
    seen: (items: Thing[], more = false, key?: string) => say("task.habits.seen", { source: "mail", items, more }, key),
    answer: (kind: string, act: string, chose: string) => say("task.human.decided", { chose, decidedBy: "the owner", subject: { habit: { source: "mail", kind, act } } }),
    /** the mailbox worker has done what it was told */
    moved: (emit: Said[]) => emit.flatMap((e) => (e.type === "task.habits.do_requested" ? (e.payload["items"] as { id: string; to: string }[]).map((i): Thing => ({ ...kept().things[i.id]!, place: i.to, ours: true })) : [])),
    later: (ms: number) => void (nowMs += ms),
    now: () => nowMs,
  };
}

test("each guess is made by the earlier ones only: the first letters of a kind prove nothing", () => {
  const past = prove(weekly(20, "trash"), RULES);
  assert.deepEqual([past.settled, past.guessed, past.right], [20, 15, 15]);
  const turned = prove([...weekly(20, "trash").map((t) => ({ ...t, at: iso(Date.parse(t.at) - 200 * DAY) })), ...weekly(10, "archive")], RULES);
  assert.equal(turned.right, 15, "a habit that has changed is right as long as it lasted, and not a day longer");
  assert.ok(turned.guessed <= 18, `and after a few mistakes nothing is guessed any more (${turned.guessed})`);
});

test("a narrower kind has a mind of its own: the shop whose offers are thrown away also sends bills", () => {
  const offers = weekly(30, "trash", { kinds: ["news@shop.example", "@shop.example"] });
  const bills = weekly(12, "folder:Bills", { kinds: ["bills@shop.example", "@shop.example"], read: true });
  const past = prove([...offers, ...bills, thing(0, "inbox", { kinds: ["bills@shop.example", "@shop.example"] })], RULES);
  const by = Object.fromEntries(past.proofs.map((p) => [p.kind, [p.act, p.readFirst]]));
  assert.deepEqual([by["news@shop.example"], by["bills@shop.example"]], [["trash", false], ["folder:Bills", true]]);
  assert.equal(past.habits.guess(thing(0, "inbox", { kinds: ["bills@shop.example", "@shop.example"] })), "folder:Bills");
});

test("nobody is judged by somebody else's letters, and an answer is never foreseen as something to do", () => {
  const past = prove([...weekly(20, "trash", { kinds: ["anna@gmail.com"] }), ...weekly(20, "archive", { kinds: ["boris@gmail.com"], answered: true })], RULES);
  assert.equal(past.habits.guess(thing(0, "inbox", { kinds: ["new-customer@gmail.com"] })), undefined);
  assert.deepEqual(past.proofs.map((p) => p.kind), ["anna@gmail.com"], "what gets an answer is the owner's");
});

test("the first look tells what the past has shown, and asks for a habit with its proof", (t) => {
  const d = desk(t, { language: "ru" });
  const past = [...weekly(30, "trash"), thing(3, "archive", { title: "Offer 7" }), ...weekly(3, "trash"), thing(0, "inbox", { title: "New offers" })];
  assert.deepEqual(d.seen(past.slice(0, 10), true), [], "while more is to come nothing is concluded");
  const emit = d.seen(past.slice(10));
  assert.deepEqual(words(emit), [
    "send_requested: Просмотрено писем: 34, и видно, что с ними стало. Из них можно было убрать за тебя: 29, и так же, как убираешь ты: 28. Привычек, о которых есть вопрос: 1. Дальше просто смотрю.",
    "decision_requested: Убирать за тебя? @shop.example → в корзину",
  ]);
  const q = emit[1]!.payload;
  assert.equal(
    q["detail"],
    `Таких писем за год: 35, сейчас в месяц: 6. Они уходят в корзину непрочитанными.
Проверено на прошлых письмах, каждый раз сначала догадка, потом твой ответ: совпало 28 из 29.
Ошибка была бы тут: "Offer 7" (в архив).
Сейчас во входящих таких 1: "New offers".

Ответишь «да», и они будут уходить туда сами. Одно из двадцати останется лежать, чтобы увидеть, что ты с ним сделаешь. Вернёшь два письма назад, и это прекратится.`,
  );
  assert.deepEqual([q["options"], q["subject"]], [["on", "watch", "never"], { habit: { source: "mail", kind: "@shop.example", act: "trash" } }]);
  assert.deepEqual(d.seen([]), [], "it is asked once, and told once");
});

test("what was never seen on the desk is not asked about: a filter of the mail service puts it away already", (t) => {
  assert.deepEqual(words(desk(t).seen(weekly(30, "folder:Lists"))), ["send_requested: I have looked through 30 letters and what you did with them. 25 of them could have been put away for you, and 25 times it would have been the way you did it. I go on watching."]);
});

test("three questions wait at the most, those with the most letters first, and the next one comes after an answer", (t) => {
  const d = desk(t);
  const from = (who: string, n: number): Thing[] => [...weekly(n, "trash"), thing(0, "inbox")].map((x) => ({ ...x, kinds: [who] }));
  const emit = d.seen([...from("a@x", 16), ...from("b@x", 30), ...from("c@x", 20), ...from("d@x", 17), ...from("b@x", 30)]);
  assert.deepEqual(emit.slice(1).map((e) => (e.payload["subject"] as { habit: { kind: string } }).habit.kind), ["b@x", "a@x", "c@x"]);
  assert.deepEqual(words(d.answer("a@x", "trash", "never")), ["decision_requested: May I put these away? d@x → to the trash"]);
});

test("a yes takes along what lies there now, and from then on what comes, but not what the owner has marked", (t) => {
  const d = desk(t);
  const lying = [thing(0, "inbox"), thing(0, "inbox", { starred: true }), thing(0, "inbox", { answered: true })];
  d.seen([...weekly(30, "trash"), ...lying]);
  const go = d.answer("@shop.example", "trash", "on");
  assert.deepEqual(go.map((e) => [e.type, e.payload]), [["task.habits.do_requested", { source: "mail", items: [{ id: lying[0]!.id, to: "trash" }], approved: { rule: "@shop.example → trash, a habit allowed by the owner on 2026-12-23" } }]]);
  assert.deepEqual(d.seen(d.moved(go)), []);
  const next = thing(-0.5, "inbox");
  assert.deepEqual(d.seen([next])[0]!.payload["items"], [{ id: next.id, to: "trash" }]);
});

test("what the owner reads first stays until it was read, and a while longer", (t) => {
  const d = desk(t);
  const bill = thing(0, "inbox");
  d.seen([...weekly(30, "folder:Bills", { read: true }), bill]);
  assert.deepEqual(d.answer("@shop.example", "folder:Bills", "on"), [], "it was not read yet");
  d.later(HOUR);
  assert.deepEqual(d.seen([{ ...bill, read: true }]), [], "it is being read");
  d.later(HOUR);
  assert.deepEqual(d.seen([])[0]!.payload["items"], [{ id: bill.id, to: "folder:Bills" }]);
});

test("one in twenty is left lying, and says whether the habit still holds", () => {
  const ids = Array.from({ length: 20_000 }, (_, i) => `x${i}`);
  const share = ids.filter(isSample).length / ids.length;
  assert.ok(share > 0.045 && share < 0.055, String(share));
  const h = { state: "on", act: "trash", since: iso(NOW - 30 * DAY), times: 1 } as const;
  const sample = (place: string): Kept => ({ ...thing(10, place), id: ids.find((x) => isSample(x))! });
  assert.deepEqual(record([sample("archive")], "@shop.example", h, RULES), { wrong: [{ title: "letter of 10 days ago", did: "archive" }], looked: 1 });
  assert.deepEqual(record([sample("trash")], "@shop.example", h, RULES), { wrong: [], looked: 1 });
});

test("two letters put back, and the habit is the owner's again: nothing more is moved, and it says so", (t) => {
  const d = desk(t, { language: "ru" });
  d.seen([...weekly(30, "trash"), ...[1, 2, 3].map((i) => thing(0, "inbox", { title: `Offer ${i}` }))]);
  const gone = d.moved(d.answer("@shop.example", "trash", "on"));
  assert.equal(gone.length, 3);
  d.seen(gone);
  const back = (x: Thing): Thing => ({ ...x, place: "inbox", ours: undefined as never, undone: true });
  assert.deepEqual(d.seen([back(gone[0]!)]), [], "one mistake is no reason yet, and that letter stays where the owner has put it");
  const emit = d.seen([back(gone[1]!), thing(-0.1, "inbox")]);
  assert.deepEqual(words(emit), ['send_requested: @shop.example: эти письма снова твои, сами они в корзину больше не уходят. Из последних два раза вышло не так, как хочешь ты: "Offer 1" (обратно во входящие), "Offer 2" (обратно во входящие).']);
  assert.deepEqual([d.kept().habits["@shop.example"]!.state, d.kept().habits["@shop.example"]!.lost], ["watch", true]);

  // the old way again: at first the mistakes weigh too much, then it has to be right twenty times, and then it may ask
  d.later(60 * DAY);
  const more = Array.from({ length: 38 }, (_, i) => ({ ...thing(0, "trash"), at: iso(d.now() - (50 - i) * DAY) }));
  assert.deepEqual(d.seen([...more.slice(1), { ...thing(0, "inbox"), at: iso(d.now()) }]), []);
  const asks = d.seen(more.slice(0, 1));
  assert.equal(asks.length, 1);
  assert.match(String(asks[0]!.payload["detail"]), /^Это уже было разрешено, и потом вышло две ошибки/);
});

test("never is never, also for the narrower kinds; and after 'not yet' it takes longer each time", (t) => {
  const d = desk(t);
  d.seen([...weekly(30, "trash"), thing(0, "inbox")]);
  d.answer("@shop.example", "trash", "watch");
  assert.deepEqual(d.seen([thing(0, "inbox")]), []);
  d.later(30 * DAY);
  const right = (n: number): Thing[] => Array.from({ length: n }, () => ({ ...thing(0, "trash"), at: iso(d.now() - DAY) }));
  assert.deepEqual(d.seen(right(19)), []);
  assert.match(String(d.seen([...right(1), { ...thing(0, "inbox"), at: iso(d.now()) }])[0]!.payload["detail"]), /^You said to wait/);
  d.answer("@shop.example", "trash", "never");
  assert.deepEqual(d.seen([...right(100), { ...thing(0, "inbox"), at: iso(d.now()) }]), []);
});

test("the same message again gives the same answer, and asks and does nothing twice", (t) => {
  const d = desk(t);
  const first = d.seen([...weekly(30, "trash"), thing(0, "inbox")], false, "again");
  assert.deepEqual(d.seen([], false, "again"), first);
  assert.equal(new Set(first.map((e) => e.idempotency_key)).size, first.length);
});

test("in its place among the others: the question goes to the person, the letters to whoever moves them", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "apprentice-cell-"));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  for (const name of ["apprentice", "mail-habits", "human-inbox"]) writeFileSync(join(root, "out", "config", "cells", `${name}.json`), JSON.stringify({ enabled: true }));
  const clock = { now: () => Date.now(), sleep: async () => {} };
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "budget.sqlite"), { limitUsd: 1, clock }), clock };
  t.after(() => (medium.budget.close(), rmSync(root, { recursive: true, force: true })));
  const cartridge = (name: string, consumes: string[]) => ({ name, domain: "d", workflow: name, consumes, produces: [], cell_contract_version: 1 });
  const registry = new StaticRegistry([cartridge("apprentice", ["task.habits.seen", "task.human.decided"]), cartridge("mail-habits", ["task.habits.do_requested"]), cartridge("human-inbox", ["task.human.decision_requested"])]);
  const cell = await Cell.open({ cellRoot: HERE, orgRoot: join(HERE, "..", ".."), instanceRoot: root, medium, registry });
  const at = (days: number): string => iso(Date.now() - days * DAY);
  const items = [...Array.from({ length: 30 }, (_, i) => ({ ...thing(0, "trash"), at: at(40 - i) })), { ...thing(0, "inbox"), at: at(0) }];
  const r = await cell.invoke({ source: "mail", items }, { type: "task.habits.seen", idempotencyKey: "s1" });
  assert.equal(r.status, "ok", r.error ?? "");
  const asked = payloadOf(JSON.parse(medium.delivery.claimNext("human-inbox")!.body) as Envelope);
  const said = await cell.invoke({ chose: "on", decidedBy: "me", subject: asked["subject"] }, { type: "task.human.decided", idempotencyKey: "d1" });
  assert.equal(said.status, "ok", said.error ?? "");
  assert.deepEqual(payloadOf(JSON.parse(medium.delivery.claimNext("mail-habits")!.body) as Envelope), { source: "mail", items: [{ id: items.at(-1)!.id, to: "trash" }], approved: { rule: `@shop.example → trash, a habit allowed by me on ${iso(Date.now()).slice(0, 10)}` } });
  const other = await cell.invoke({ chose: "send", subject: { kind: "letter", letter: "x" } }, { type: "task.human.decided", idempotencyKey: "d2" });
  assert.deepEqual([other.status, other.emitted], ["ok", []], "everybody's decisions come by here");
});
