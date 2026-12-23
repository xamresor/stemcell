// The question goes to the owner, not only the owner to the page (2026-12-23): a chat with a button for each option,
// once more after a day, and a word at the deadline. Whatever way the answer comes, it settles the decision once.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeOf } from "../steps/ask.mjs";
import { renderInbox } from "../steps/draw.mjs";
import pending from "../steps/pending.mjs";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const HOUR = 3_600_000;
const LETTER = {
  id: "letter:abc",
  title: "Отправить это? Кому: anna",
  detail: "Кто написал: writer\n\nHallo Anna",
  options: ["send", "correct", "no"],
  labels: { send: "отправить", correct: "исправить", no: "нет" },
  words_for: "correct",
  words_from: "Hallo Anna",
  subject: { kind: "letter", letter: "abc" },
};
const code = (option) => codeOf(LETTER, option);

/** An inbox with a store of its own. Each message is a run, and what it announced is told by type. */
function inbox(config = {}) {
  const cellOut = mkdtempSync(join(tmpdir(), "sc3-ask-"));
  let n = 0;
  const hears = async (type, input, { at = NOW, key = `m${++n}`, trace = "t-letter" } = {}) => {
    const said = await pending({ type, input, messageKey: key, trace, config: { askAt: "owner", language: "ru", timezone: "Europe/Riga", defaultOwner: "Roman", ...config }, paths: { cellOut }, state: {} }, at);
    const of = (t) => (said.output.emit ?? []).filter((e) => e.type === t);
    return { ...said.output, all: said.output.emit ?? [], asked: of("task.comms.send_requested"), notes: of("task.human.decision_waits"), decided: of("task.human.decided"), overdue: of("task.human.decision_overdue"), said: said.output.notes ?? [] };
  };
  return {
    hears,
    ask: (more = {}, o) => hears("task.human.decision_requested", { ...LETTER, ...more }, o),
    press: (option, more = {}, o = {}) => hears("task.comms.answered", { code: code(option), who: "roman", chat_id: 7, ...more }, { trace: "t-press", ...o }),
    cleanup: () => rmSync(cellOut, { recursive: true, force: true }),
  };
}

test("a decision goes to the owner's place whole, with a button for each option", async () => {
  const b = inbox();
  const { asked, notes } = await b.ask();
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].payload, {
    to: "owner",
    text: "Отправить это? Кому: anna\n\nКто написал: writer\n\nHallo Anna\n\nЖду до 2026-12-25 14:00. Молчание ничего не разрешает.",
    buttons: [{ text: "отправить", code: code("send") }, { text: "исправить", code: code("correct") }, { text: "нет", code: code("no") }],
    words_for: code("correct"),
  });
  assert.ok(Buffer.byteLength(code("correct")) <= 64, "a messenger allows no more");
  assert.deepEqual(notes.map((e) => [e.payload.why, e.after_ms]), [["remind", 24 * HOUR], ["due", 48 * HOUR]]);
  b.cleanup();
});

test("a pressed button is the answer, and it goes on with the story of whoever asked", async () => {
  const b = inbox();
  await b.ask();
  const { decided, asked } = await b.press("send");
  assert.equal(decided.length, 1);
  assert.deepEqual([decided[0].payload.chose, decided[0].payload.decidedBy, decided[0].payload.subject, decided[0].trace], ["send", "roman", LETTER.subject, "t-letter"]);
  assert.deepEqual(asked, [], "the chat shows by itself which button was pressed");
  b.cleanup();
});

test("an option that needs words brings them, and is no answer without them", async () => {
  const b = inbox();
  await b.ask();
  assert.match((await b.press("correct")).said[0], /needs the words/);
  const { decided } = await b.press("correct", { text: "Hello Anna" });
  assert.deepEqual([decided[0].payload.chose, decided[0].payload.text], ["correct", "Hello Anna"]);
  b.cleanup();
});

test("an older copy of a settled question says how it was settled", async () => {
  const b = inbox();
  await b.ask();
  await b.press("no");
  const { decided, asked } = await b.press("send");
  assert.deepEqual(decided, []);
  assert.equal(asked[0].payload.text, "Это уже решено: нет (roman). Отправить это? Кому: anna");
  b.cleanup();
});

test("an answer to somebody else's question is left to them", async () => {
  const b = inbox();
  await b.ask();
  for (const other of ["stop:0123456789ab", "0123456789ab:0", `${code("send").slice(0, -1)}9`]) {
    assert.deepEqual((await b.hears("task.comms.answered", { code: other, who: "roman" })).all, [], other);
  }
  b.cleanup();
});

test("after a day it is asked again, and at the deadline the owner hears that nothing was done", async () => {
  const b = inbox();
  const { notes } = await b.ask();
  const again = await b.hears("task.human.decision_waits", notes[0].payload, { at: NOW + 24 * HOUR });
  assert.match(again.asked[0].payload.text, /^Всё ещё жду ответа: Отправить это\?/);
  assert.equal(again.asked[0].payload.buttons.length, 3);
  const over = await b.hears("task.human.decision_waits", notes[1].payload, { at: NOW + 48 * HOUR });
  assert.match(over.asked[0].payload.text, /^Срок ответа вышел[^]*Ничего не сделано\. Ответить ещё можно\.$/);
  assert.equal(over.overdue.length, 1, "on time, and not when somebody happens to look");
  assert.equal((await b.press("send", {}, { at: NOW + 50 * HOUR })).decided.length, 1, "a late answer is an answer");
  b.cleanup();
});

test("a settled one is not asked about again, and a machine that slept says it once", async () => {
  const b = inbox();
  const { notes } = await b.ask();
  await b.press("no");
  for (const n of notes) assert.deepEqual((await b.hears("task.human.decision_waits", n.payload, { at: NOW + 72 * HOUR })).all, []);
  const late = inbox();
  const slept = (await late.ask()).notes;
  const said = [];
  for (const n of slept) said.push(...(await late.hears("task.human.decision_waits", n.payload, { at: NOW + 72 * HOUR })).asked);
  assert.deepEqual(said.map((e) => e.payload.text.split(":")[0]), ["Срок ответа вышел"]);
  late.cleanup();
  b.cleanup();
});

test("without a place to ask at there is the page, and the deadline still holds", async () => {
  const b = inbox({ askAt: "" });
  const { asked, notes } = await b.ask();
  assert.deepEqual(asked, []);
  assert.deepEqual((await b.hears("task.human.decision_waits", notes[1].payload, { at: NOW + 48 * HOUR })).all.map((e) => e.type), ["task.human.decision_overdue"]);
  const none = inbox({ remindHours: 0 });
  assert.deepEqual((await none.ask()).notes.map((e) => e.payload.why), ["due"]);
  none.cleanup();
  b.cleanup();
});

test("the same message run again asks again under the same keys; another message with that id asks nothing", async () => {
  const b = inbox();
  const keys = (r) => r.all.map((e) => e.idempotency_key);
  const first = await b.ask({}, { key: "k" });
  assert.equal(keys(first).length, 3);
  assert.deepEqual(keys(await b.ask({}, { key: "k" })), keys(first));
  assert.deepEqual(keys(await b.ask({}, { key: "other" })), []);
  b.cleanup();
});

test("the page has the same buttons' words, and a place for the person's own", async () => {
  const b = inbox();
  const { decisions } = await b.ask({ words_from: "Hallo <b>Anna</b>" });
  const page = renderInbox({ open: [] }, NOW, decisions);
  assert.match(page, /<option value="correct">исправить<\/option>/);
  assert.match(page, /<textarea name="text"[^>]*>Hallo &lt;b&gt;Anna&lt;\/b&gt;<\/textarea>/);
  assert.match((await b.hears("task.human.decision_requested", { ...LETTER, id: "x", words_for: "rewrite" })).said[0], /words_for names "rewrite"/);
  b.cleanup();
});
