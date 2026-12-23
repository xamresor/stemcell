// The letter to the owner (2026-12-23). What needs a hand stands first, a quiet week is said in one line, nothing is told
// twice, and what stood for weeks cannot be overlooked.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, MemoryDelivery, MemoryJournal, type ClockPort } from "@stem-cell/medium";
import { Cell, StaticRegistry, makeEnvelope, payloadOf, type Envelope, type ReportView } from "@stem-cell/cell";
import { dueSince, heard, type Question } from "../steps/remember.js";
import { letter } from "../steps/words.js";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const DAY = 24 * 3_600_000;
const MONDAY = Date.parse("2026-12-21T06:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

const QUIET: ReportView = {
  since: "2026-12-14T06:00:00.000Z",
  until: "2026-12-21T06:00:00.000Z",
  ...{ workers: [], deeds: [], spend: { costUsd: 0 }, price: "", asked: 0, budget: { spentUsd: 0, limitUsd: 3 }, saved: [], trouble: [], handed: [], queue: [], code: [] },
};
const GOAL = { goal: 95, sample: 50, every: 20, tries: 5 };
const BUSY: ReportView = {
  ...QUIET,
  workers: [
    { cell: "lead-triage", runs: 40, gave: 12, spend: { costUsd: 1.2 }, price: "$1.20" },
    { cell: "lead-letter", runs: 18, gave: 17, spend: { costUsd: 0.54 }, price: "$0.54" },
    { cell: "getapro-collect", runs: 1118, gave: 0, spend: { costUsd: 0 }, price: "" },
  ],
  deeds: [{ what: "mail", times: 12, allowed: 5 }, { what: "telegram message", times: 3, allowed: 0 }],
  ...{ spend: { costUsd: 1.74 }, asked: 60, budget: { spentUsd: 1.9, limitUsd: 3 } },
  saved: [{ cell: "lead-triage", step: "judge", answers: 40, usd: 0.8 }],
  trouble: [
    { cell: "sslv-it-collect", step: "fetch", status: "needs_human", note: "the feed changed", times: 654, since: "2026-11-25T15:00:00.000Z" },
    { cell: "mail-gateway", step: "poll", status: "failed", times: 48, since: "2026-12-15T06:00:00.000Z", until: "2026-12-17T06:00:00.000Z" },
  ],
  handed: [{ cell: "lead-letter", step: "verify", note: "order 2 has no price", times: 2, since: "2026-12-18T06:00:00.000Z" }],
  queue: [{ cell: "lead-triage", waiting: 4, dead: 0 }, { cell: "task-intake", waiting: 0, dead: 3 }],
  copied: "2026-12-20T03:00:00.000Z",
  code: [
    { cell: "lead-triage", step: "judge", state: "on", stateSince: "2026-12-18T06:00:00.000Z", version: 2, runs: 9, usd: 0, examples: 50, goal: GOAL, checked: { judged: 50, matched: 48 } },
    { cell: "lead-letter", step: "write", state: "trying", version: 1, now: 0.31, nowOf: 50, tried: "2026-12-19T06:00:00.000Z", misses: 5, givenUp: true, runs: 9, usd: 0, examples: 50, goal: GOAL, checked: { judged: 20, matched: 17 } },
    { cell: "task-intake", step: "read", state: "trying", version: 0, tried: "2026-12-19T06:00:00.000Z", misses: 5, givenUp: true, runs: 9, usd: 0, examples: 50, goal: GOAL, checked: { judged: 0, matched: 0 } },
    { cell: "old-news", step: "read", state: "trying", version: 1, tried: "2026-11-19T06:00:00.000Z", misses: 5, givenUp: true, runs: 9, usd: 0, examples: 50, goal: GOAL, checked: { judged: 0, matched: 0 } },
  ],
};
const QUESTIONS: Question[] = [
  { id: "a", title: "Send this? To: Anna", at: "2026-12-19T06:00:00.000Z" },
  { id: "b", title: "x", at: "2026-12-20T06:00:00.000Z" },
  { id: "c", title: "y", at: "2026-12-15T06:00:00.000Z", missed: "2026-12-17T06:00:00.000Z" },
];

test("what needs the owner stands first, then what was done, then the money", () => {
  const { subject, text } = letter(BUSY, QUESTIONS, { language: "ru", timezone: "Europe/Riga" });
  assert.equal(subject, "Отчёт: 14 декабря — 21 декабря");
  assert.equal(
    text,
    `Отчёт: 14 декабря — 21 декабря

Нужна твоя рука
· ждут ответа: 2, дольше всех с 19 декабря: «Send this? To: Anna»
· остались без ответа, срок вышел: 1
· sslv-it-collect стоит с 25 ноября, попыток: 654: the feed changed
· lead-letter отдал тебе: 2: order 2 has no price
· брошены после всех попыток: task-intake 3
· ждут денег или модели: lead-triage 4

Сделано
· сделано снаружи: mail 12, telegram message 3; ты разрешил сам: 5
· результаты: lead-letter 17, lead-triage 12
· mail-gateway снова работает, стоял с 15 декабря по 17 декабря
· lead-triage/judge: вместо модели теперь отвечает код, версия 2, верно 48 из 50
· lead-letter/write: дальше код не идёт, попыток подряд без пользы: 5. Он даёт 31% ответов модели, остальное за ней
· task-intake/read: кодом этот шаг не становится, попыток подряд без пользы: 5

Деньги
· потрачено: $1.74, вопросов к моделям: 60 (lead-triage $1.20, lead-letter $0.54)
· осталось: $1.10 из $3.00
· сбережено около $0.80: код ответил вместо модели 40 раз

Последняя копия этой машины: 20 декабря.`,
  );
});

test("a week in which nothing happened is told as well: a letter that comes says that the machine lives", () => {
  const noCopy = "There is no copy of this machine: if its disk dies, all of this is gone. To make one: stem-cell copy <folder>";
  assert.equal(letter(QUIET, [], {}).text, `Report, 14 December to 21 December\n\nNothing needs you: nothing stands still, and nobody waits.\n\nNobody worked: not a single run.\n\n${noCopy}`);
  const looked = { ...QUIET, workers: [{ cell: "reader", runs: 168, gave: 0, spend: { costUsd: 0, onPlan: true }, price: "" }], asked: 7 };
  assert.match(letter(looked, [], {}).text, /the workers looked 168 times and found nothing to do\n\nMoney\n· questions to models: 7, on the subscription\n\n/);
});

test("one report for a week, or for a day, and each begins where the last one ended", () => {
  const o = { key: "k2", nowMs: MONDAY, every: "week", timezone: "Europe/Riga" };
  const last = (until: number, key = "k1") => ({ key, since: iso(until - DAY), until: iso(until) });
  assert.equal(dueSince(undefined, o), iso(MONDAY - 7 * DAY), "the first one tells of a week");
  assert.equal(dueSince(last(MONDAY - 7 * DAY), o), iso(MONDAY - 7 * DAY));
  assert.equal(dueSince(last(MONDAY), { ...o, nowMs: MONDAY + 6 * DAY }), undefined, "the week has had its report");
  assert.equal(dueSince(last(MONDAY - 4 * DAY), o), iso(MONDAY - 4 * DAY), "a machine that was off on Monday reported on Thursday");
  assert.equal(dueSince(last(MONDAY, "k2"), o), iso(MONDAY - DAY), "the same message again gets the same letter");
  assert.equal(dueSince(last(MONDAY - DAY), { ...o, every: "day" }), iso(MONDAY - DAY));
  assert.equal(dueSince(last(MONDAY - 3_600_000), { ...o, every: "day" }), undefined);
  assert.equal(dueSince(last(MONDAY - 200 * DAY), o), iso(MONDAY - 31 * DAY));
  // Sunday 22:30 in Greenwich is Monday in Riga
  assert.equal(dueSince(last(MONDAY - 7 * DAY), { ...o, nowMs: Date.parse("2026-12-20T22:30:00.000Z") }), iso(MONDAY - 7 * DAY));
});

test("a question is remembered until somebody answers it, and one whose time has passed is told once", () => {
  const ask = (id: string) => ({ id, title: `T ${id}`, options: ["yes", "no"] });
  let q: Question[] = [];
  for (const [type, input] of [["task.human.decision_requested", ask("a")], ["task.human.decision_requested", ask("a")], ["task.human.decision_requested", { decisionRequest: ask("b") }], ["task.human.decided", { id: "a" }], ["task.human.decision_overdue", { id: "b" }]] as const) q = heard(q, type, input, "2026-12-20");
  assert.deepEqual(q, [{ id: "b", title: "T b", at: "2026-12-20", missed: "2026-12-20" }]);
  assert.deepEqual(heard(q, "task.human.decided", {}, "x"), q);
});

test("in the organism: the letter goes to the owner's place, once a week, with what the journal knows", async () => {
  const root = mkdtempSync(join(tmpdir(), "report-"));
  let now = Date.now() - 2 * DAY; // the steps read the real clock, so the journal is told of two days ago
  const clock: ClockPort = { now: () => now, sleep: () => Promise.resolve() };
  const journal = new MemoryJournal(clock);
  const medium = { delivery: new MemoryDelivery({ clock }), journal, clock, budget: new Ledger(join(root, "budget.sqlite"), { limitUsd: 5, clock }) };
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  for (const name of ["owner-report", "courier"]) writeFileSync(join(root, "out", "config", "cells", `${name}.json`), '{"enabled": true}');
  const entry = (name: string, consumes: string[] = []) => ({ name, domain: "d", workflow: name, consumes, produces: [], cell_contract_version: 1 });
  const cell = await Cell.open({ cellRoot: HERE, orgRoot: join(HERE, "..", ".."), instanceRoot: root, medium, registry: new StaticRegistry([entry("owner-report"), entry("courier", ["task.comms.send_requested"])]) });
  const tell = async (type: string, payload: Record<string, unknown>, key: string) => {
    medium.delivery.enqueue("owner-report", { idemKey: key, type, body: JSON.stringify(makeEnvelope({ type, payload, source: "test", idempotencyKey: key })) });
    const [r] = await cell.pump();
    assert.equal(r!.status, "ok", r!.error);
  };
  const letters = (): { to: string; text: string }[] => {
    const out: { to: string; text: string }[] = [];
    for (let m = medium.delivery.claimNext("courier"); m; m = medium.delivery.claimNext("courier")) {
      out.push(payloadOf(JSON.parse(m.body) as Envelope) as unknown as { to: string; text: string });
      medium.delivery.complete(m.seq);
    }
    return out;
  };

  for (let i = 0; i < 3; i++) journal.append({ runId: `f${i}`, cell: "reader", step: "fetch", executor: "code", ms: 1, outputHash: "", status: "needs_human", note: "the feed changed" });
  await tell("task.human.decision_requested", { id: "q1", title: "May I?", options: ["yes", "no"] }, "q1");
  now = Date.now();
  await tell("task.ops.report_due", {}, "first");
  const [first, ...more] = letters();
  assert.deepEqual([first!.to, more.length], ["owner", 0]);
  assert.match(first!.text, /questions that wait: 1, the oldest since \d+ \w+: "May I\?"\n· reader stands since \d+ \w+ \(3 times\): the feed changed\n/);
  await tell("task.ops.report_due", {}, "second");
  assert.deepEqual(letters(), []);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});
