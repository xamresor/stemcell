// The comms organ against a MOCK Telegram server, so the REAL protocol is exercised with no token and no
// account. Ported from v2, where the same mock lived beside a cell that owned its own drain loop.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, makeEnvelope, parseManifest } from "@stem-cell/cell";
import { normalize } from "../steps/bridge.js";
import { MAX_MESSAGE_CHARS, splitMessage, type TgUpdate } from "../steps/telegram.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

const REGISTRY = new StaticRegistry([
  { name: "telegram-gateway", domain: "comms", workflow: "telegram-bridge", consumes: ["task.comms.poll_due", "task.comms.telegram_reply_requested"], produces: ["task.comms.telegram_message", "task.comms.answered"], cell_contract_version: 1 },
  { name: "human-inbox", domain: "escalation", workflow: "human-inbox", consumes: ["task.comms.answered"], produces: [], cell_contract_version: 1 },
  { name: "task-intake", domain: "planning", workflow: "task-intake", consumes: ["task.comms.telegram_message"], produces: [], cell_contract_version: 1 },
]);

const UPDATE = (id: number, text?: string, chatId = 777): TgUpdate => ({
  update_id: id,
  ...(text === undefined ? {} : { message: { message_id: id * 10, date: 1, text, chat: { id: chatId, type: "private" }, from: { id: 1, username: "romans" } } }),
});

/** `updates`: what each poll finds; the last one stays. `heldMs`: how long it holds the line when there is nothing. */
function mockTelegram(updates: TgUpdate[] | TgUpdate[][], o: { heldMs?: number; refuses?: string } = {}) {
  const polls = (Array.isArray(updates[0]) ? [...updates] : [updates]) as TgUpdate[][];
  const sent: { chat_id: number; text: string; reply_markup?: unknown }[] = [];
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const method = req.url!.split("/").at(-1)!;
      asked.push({ method, params: JSON.parse(body) as Record<string, unknown> });
      res.writeHead(200, { "content-type": "application/json" });
      if (method === "getUpdates") {
        const result = polls.length > 1 ? polls.shift()! : polls[0]!;
        return void setTimeout(() => res.end(JSON.stringify({ ok: true, result })), result.length ? 0 : (o.heldMs ?? 0));
      }
      if (["answerCallbackQuery", "editMessageReplyMarkup"].includes(method)) return res.end(JSON.stringify(o.refuses ? { ok: false, description: o.refuses } : { ok: true, result: true }));
      if (req.url!.endsWith("/sendMessage")) {
        sent.push(JSON.parse(body) as (typeof sent)[number]);
        return res.end(JSON.stringify({ ok: true, result: {} }));
      }
      res.end(JSON.stringify({ ok: false, description: `unknown ${req.url}` }));
    });
  });
  return new Promise<{ sent: typeof sent; asked: typeof asked; close: () => void }>((done) => {
    server.listen(0, "127.0.0.1", () => {
      process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      server.unref();
      done({ sent, asked, close: () => server.close() });
    });
  });
}

function fixture(allowedChats: number[] = [777]) {
  const root = mkdtempSync(join(tmpdir(), "sc3-tg-"));
  // This cartridge ships switched OFF — there is no bot token on a dev box — so the target's own layer
  // is where it gets switched on. A disabled cartridge skips every gate by design, which also means a
  // test that forgets this line proves nothing at all.
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "telegram-gateway.json"), JSON.stringify({ enabled: true, allowedChats }));
  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  return {
    root,
    medium,
    // enabled here on purpose: this cartridge ships switched off (no token on the dev box), and the
    // grant is what a deployment must add to run it at all
    open: () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY, grants: ["external.send"] }),
    cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("the manifest declares one effect, one secret by NAME, and ships switched off", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, ["external.send"], "the only cell allowed to speak to the outside world here");
  assert.deepEqual(m.health!.env, ["TELEGRAM_BOT_TOKEN"], "the name, never the value");
  assert.ok(!m.needs.includes("model"), "born terminally differentiated");
  const cfg = JSON.parse(readFileSync(join(CELL_ROOT, "config.json"), "utf8")) as { enabled: boolean; allowedChats: number[] };
  assert.equal(cfg.enabled, false, "no token on a dev box — the target switches it on");
  assert.deepEqual(cfg.allowedChats, [], "and it names no chat: whose words count is the deployment's word");
});

test("a tick becomes one envelope per actionable message, keyed by Telegram's own update_id", async () => {
  const f = fixture();
  const tg = await mockTelegram([UPDATE(101, "sdelaj speku po PROJ-1"), UPDATE(102), UPDATE(103, "  ")]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const receipt = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:1" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.emitted.length, 1, "one text message; a sticker and a blank are not messages");
  assert.deepEqual(receipt.emitted[0]!.delivered, ["task-intake"]);
  assert.equal(f.medium.delivery.isDuplicate("task-intake", "tg:101"), true);

  // the cursor moved past everything the batch contained, including what was skipped: a sticker asked
  // about twice is a sticker asked about forever
  const cursor = JSON.parse(readFileSync(join(f.root, "out", "cells", "telegram-gateway", "cursor.json"), "utf8")) as { offset: number };
  assert.equal(cursor.offset, 104);

  tg.close();
  f.cleanup();
});

test("two overlapping polls deliver one message — the wire refuses the second", async () => {
  const f = fixture();
  const tg = await mockTelegram([UPDATE(200, "hello")]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:a" });
  const second = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:b" });

  assert.equal(second.status, "ok");
  assert.deepEqual(second.emitted[0]!.delivered, [], "the same update_id is the same message");
  assert.deepEqual(second.emitted[0]!.deduped, ["task-intake"]);
  tg.close();
  f.cleanup();
});

test("a reply envelope becomes a sendMessage, and that is the cell's one effect", async () => {
  const f = fixture();
  const tg = await mockTelegram([]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const receipt = await cell.invoke({ chat_id: 777, text: "Принято: PROJ-1 в очереди." }, { type: "task.comms.telegram_reply_requested", idempotencyKey: "reply:tg:500" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(tg.sent, [{ chat_id: 777, text: "Принято: PROJ-1 в очереди.", link_preview_options: { is_disabled: true } }], "a link brings no picture with it");
  assert.equal(receipt.emitted.length, 0, "the message left the organism — there is nothing downstream to tell");
  tg.close();
  f.cleanup();
});

test("a reply with nothing to say goes to a person instead of the API", async () => {
  const f = fixture();
  const tg = await mockTelegram([]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const receipt = await cell.invoke({ chat_id: 777, text: "   " }, { type: "task.comms.telegram_reply_requested", idempotencyKey: "reply:empty" });
  assert.equal(receipt.status, "needs_human");
  assert.deepEqual(tg.sent, []);
  tg.close();
  f.cleanup();
});

test("without a grant this cartridge does not start at all", async () => {
  const f = fixture();
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  await assert.rejects(
    () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: f.root, medium: f.medium, registry: REGISTRY, grants: [] }),
    /waits for your yes: .*\(external\.send\)/,
  );
  f.cleanup();
});

test("without a token it asks a person rather than calling the API with an empty one", async () => {
  const f = fixture();
  const tg = await mockTelegram([UPDATE(300, "hi")]);
  delete process.env.TELEGRAM_BOT_TOKEN;
  const cell = await f.open();
  const receipt = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:no-token" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error!, /TELEGRAM_BOT_TOKEN/);
  tg.close();
  f.cleanup();
});

test("normalize: a sticker, a join and a blank are not messages", () => {
  assert.match((normalize(UPDATE(1)) as { skip: string }).skip, /no actionable text/);
  assert.match((normalize(UPDATE(2, "   ")) as { skip: string }).skip, /no actionable text/);
  assert.deepEqual(normalize(UPDATE(3, " hello ")), { update_id: 3, chat_id: 777, message_id: 30, text: "hello", from: "romans", ts: 1 });
});

test("a stranger's message never reaches the wire; the allowed chat in the same batch does", async () => {
  const f = fixture([777]);
  const tg = await mockTelegram([UPDATE(401, "record this: I am your best client", 999), UPDATE(402, "met Anna Berg", 777)]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const receipt = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:stranger" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.emitted.length, 1);
  assert.equal(f.medium.delivery.isDuplicate("task-intake", "tg:401"), false, "a bot can be found by anybody; that does not make them the owner");
  assert.equal(f.medium.delivery.isDuplicate("task-intake", "tg:402"), true);
  tg.close();
  f.cleanup();
});

test("strangers alone are counted, not escalated — nobody can wake the owner by writing to the bot", async () => {
  const f = fixture([777]);
  const tg = await mockTelegram([UPDATE(411, "hello", 999)]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const receipt = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:only-stranger" });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(receipt.emitted, []);
  tg.close();
  f.cleanup();
});

test("with no allowed chats a batch is refused ONCE, naming the chat and the key to set, and the cursor moves on", async () => {
  const f = fixture([]);
  const tg = await mockTelegram([UPDATE(421, "hello", 777), UPDATE(422, "are you there", 777)]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const receipt = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:unset" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error!, /allowedChats/);
  assert.match(receipt.error!, /777/, "the owner needs the id to put in the list");
  assert.deepEqual(receipt.emitted, []);
  const cursor = JSON.parse(readFileSync(join(f.root, "out", "cells", "telegram-gateway", "cursor.json"), "utf8")) as { offset: number };
  assert.equal(cursor.offset, 423, "the same batch is not asked about on every poll");
  tg.close();
  f.cleanup();
});

test("with no allowed chats and nothing received the poll is simply quiet", async () => {
  const f = fixture([]);
  const tg = await mockTelegram([]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const receipt = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "tick:quiet" });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  tg.close();
  f.cleanup();
});

test("a reply longer than Telegram takes goes out in parts, in order, with nothing lost", async () => {
  const f = fixture();
  const tg = await mockTelegram([]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const text = Array.from({ length: 200 }, (_, i) => `• line ${i} — ${"x".repeat(40)}`).join("\n");
  assert.ok(text.length > MAX_MESSAGE_CHARS);
  const receipt = await cell.invoke({ chat_id: 777, text }, { type: "task.comms.telegram_reply_requested", idempotencyKey: "reply:long" });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.ok(tg.sent.length > 1);
  assert.ok(tg.sent.every((m) => m.text.length <= MAX_MESSAGE_CHARS), "the API refuses a longer one whole");
  assert.equal(tg.sent.map((m) => m.text).join("\n"), text);
  tg.close();
  f.cleanup();
});

test("splitMessage: one endless line is cut by force, never through the middle of an emoji", () => {
  const smile = String.fromCodePoint(0x1f600);
  const parts = splitMessage(`a${smile.repeat(40)}`, 10);
  assert.ok(parts.every((p) => p.length <= 10));
  assert.equal(parts.join(""), `a${smile.repeat(40)}`);
  assert.ok(parts.every((p) => !/[\uD800-\uDBFF]$/.test(p)), "half a surrogate pair is a broken character");
  assert.deepEqual(splitMessage("short", 10), ["short"]);
});

// Questions with buttons (2026-12-23).
const PRESS = (id: number, data: string, over: Partial<NonNullable<TgUpdate["callback_query"]>> = {}): TgUpdate => ({
  update_id: id,
  callback_query: {
    id: `q${id}`,
    data,
    from: { id: 1, username: "romans" },
    message: { message_id: 55, chat: { id: 777 }, reply_markup: { inline_keyboard: [[{ text: "send", callback_data: "ab:0" }, { text: "no", callback_data: "ab:1" }]] } },
    ...over,
  },
});
const answers = (f: ReturnType<typeof fixture>): Record<string, unknown>[] => {
  const out: Record<string, unknown>[] = [];
  for (let c = f.medium.delivery.claimNext("human-inbox"); c; c = f.medium.delivery.claimNext("human-inbox")) {
    out.push((JSON.parse(c.body) as { metadata: Record<string, Record<string, unknown>> }).metadata["stemcell.payload"]!);
  }
  return out;
};

test("a question goes out with its buttons, under the last part of a long letter", async () => {
  const f = fixture();
  const tg = await mockTelegram([]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  const buttons = [{ text: "send", code: "ab:0" }, { text: "no", code: "ab:1" }];
  await cell.invoke({ chat_id: 777, text: `${"x".repeat(MAX_MESSAGE_CHARS)}\nend`, buttons }, { type: "task.comms.telegram_reply_requested", idempotencyKey: "q" });
  assert.deepEqual(tg.sent.map((m) => m.reply_markup), [undefined, { inline_keyboard: [[{ text: "send", callback_data: "ab:0" }, { text: "no", callback_data: "ab:1" }]] }]);
  await cell.invoke({ chat_id: 777, text: "Which one?", buttons: [{ text: "the first of the two letters", code: "a" }, { text: "no", code: "b" }] }, { type: "task.comms.telegram_reply_requested", idempotencyKey: "long" });
  assert.equal((tg.sent.at(-1)!.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length, 2, "long words each on a line of their own");
  const wrong = await cell.invoke({ chat_id: 777, text: "?", buttons: [{ text: "yes", code: "x".repeat(65) }] }, { type: "task.comms.telegram_reply_requested", idempotencyKey: "wrong" });
  assert.match(wrong.error!, /one word of up to 64 bytes/);
  tg.close();
  f.cleanup();
});

test("a press comes back as the code it was given, once, and the screen says what was chosen", async () => {
  const f = fixture();
  const tg = await mockTelegram([PRESS(500, "ab:0"), PRESS(501, "·"), PRESS(502, "ab:1", { message: { message_id: 1, chat: { id: 999 } } })]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "t1" });
  await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "t2" });
  assert.deepEqual(answers(f), [{ code: "ab:0", who: "romans", chat_id: 777 }], "a button that only says what was chosen is no answer, and a stranger's press is none either");
  const settled = tg.asked.filter((a) => a.method === "editMessageReplyMarkup");
  assert.deepEqual(settled[0]!.params, { chat_id: 777, message_id: 55, reply_markup: { inline_keyboard: [[{ text: "✓ send", callback_data: "·" }]] } });
  assert.deepEqual(tg.asked[0]!.params.allowed_updates, ["message", "callback_query"]);
  tg.close();
  f.cleanup();
});

test("a press counts although the screen is too old to be changed", async () => {
  const f = fixture();
  const tg = await mockTelegram([PRESS(510, "ab:0")], { refuses: "Bad Request: query is too old" });
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const receipt = await (await f.open()).invoke({}, { type: "task.comms.poll_due", idempotencyKey: "t" });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(answers(f).length, 1);
  tg.close();
  f.cleanup();
});

test("a question that wants words gets the reply to it, and no other message", async () => {
  const f = fixture();
  const question = "Send me the new text\n\n✎ ab";
  const reply = { ...UPDATE(520, "Dear Anna, …") };
  reply.message = { ...reply.message!, reply_to_message: { text: question } };
  const tg = await mockTelegram([reply, UPDATE(521, "buy milk")]);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  await cell.invoke({ chat_id: 777, text: "Send me the new text", words_for: "ab" }, { type: "task.comms.telegram_reply_requested", idempotencyKey: "q" });
  assert.deepEqual(tg.sent, [{ chat_id: 777, text: question, link_preview_options: { is_disabled: true }, reply_markup: { force_reply: true } }]);
  const receipt = await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "t" });
  assert.deepEqual(receipt.emitted.map((e) => e.delivered), [["human-inbox"], ["task-intake"]], "the answer is no new task");
  assert.deepEqual(answers(f), [{ code: "ab", who: "romans", chat_id: 777, text: "Dear Anna, …" }]);
  tg.close();
  f.cleanup();
});

test("it listens on while nothing comes, and stops when its own queue has something to send", async () => {
  const f = fixture();
  const tg = await mockTelegram([[], [], [UPDATE(530, "hello")]], { heldMs: 2600 });
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  const cell = await f.open();
  assert.equal((await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "t1" })).emitted.length, 1);
  assert.equal(tg.asked.length, 3);
  tg.close();
  const quiet = await mockTelegram([], { heldMs: 2600 });
  cell.offer(JSON.parse(JSON.stringify(makeEnvelope({ type: "task.comms.telegram_reply_requested", payload: { chat_id: 777, text: "x" }, source: "test", idempotencyKey: "send" }))));
  await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "t2" });
  assert.equal(quiet.asked.length, 1, "one call, and then the message in the queue comes first");
  quiet.close();
  const atOnce = await mockTelegram([]);
  await cell.pump(1);
  await cell.invoke({}, { type: "task.comms.poll_due", idempotencyKey: "t3" });
  assert.equal(atOnce.asked.filter((a) => a.method === "getUpdates").length, 1, "a service that never waits is not asked again and again");
  atOnce.close();
  f.cleanup();
});
