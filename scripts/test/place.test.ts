// One way out for every worker (2026-12-23), from real processes: a worker names a place, the owner is asked in a chat,
// the pressed button sends the letter, and a receipt says how it came to that.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collect } from "@stem-cell/medium";
import { canJail } from "../../cell/src/sandbox.js";
import type { Person } from "../cli/ask.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const STEM_CELL = ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts")];
const GRANTS = { effects_allow: ["external.send"] };
const OWNER = 7;
/** mail-gateway is a Python program, and a worker whose program is missing stays off. */
const noPython = spawnSync("python3", ["--version"]).status !== 0 && "no python3 on this machine";

interface Shown {
  chat_id: number;
  text: string;
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
}

/** The Telegram service: what the bot was told to say, and what people did in the chat. */
async function telegram(t: TestContext) {
  const [said, happened]: [Shown[], object[]] = [[], []];
  let from = 1;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const method = req.url!.split("/").at(-1);
      const asked = JSON.parse(body || "{}") as { offset?: number };
      if (method === "sendMessage") said.push(asked as unknown as Shown);
      const result = method === "getMe" ? { id: 1, username: "firm_bot" } : method === "getUpdates" ? happened.filter((u) => (u as { update_id: number }).update_id >= (asked.offset ?? 0)) : true;
      setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result })), method === "getUpdates" && !(result as object[]).length ? 200 : 0);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    said,
    does: (what: object) => void happened.push({ update_id: from++, ...what }),
    press(shown: Shown, label: string) {
      const button = shown.reply_markup!.inline_keyboard.flat().find((b) => b.text === label)!;
      this.does({ callback_query: { id: `p${from}`, data: button.callback_data, from: { id: OWNER, username: "roman" }, message: { message_id: 1, chat: { id: shown.chat_id }, reply_markup: shown.reply_markup } } });
    },
  };
}

const WRITER = {
  "cell.toml": `name = "writer"
domain = "demo"
workflow = "writer"
consumes = ["task.demo.letter_wanted"]
produces = ["task.comms.send_requested"]
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "write"
executor = "code"
module = "steps/write.mjs"
`,
  "steps/write.mjs": `export default async (ctx) => ({ output: { emit: { type: "task.comms.send_requested", payload: { to: ctx.input.to, subject: "Your order", text: "Dear Anna, it is ready." } } } });\n`,
};

function machine(t: TestContext, organism: object, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "place-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, value: unknown): void => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  };
  put("out/config/organism.json", organism);
  for (const [file, body] of Object.entries(WRITER)) put(`genome/writer/${file}`, body);
  const { NODE_TEST_CONTEXT: _c, TELEGRAM_BOT_TOKEN: _t, MAIL_PASSWORD: _m, ...rest } = process.env;
  const start = (...args: string[]) => spawn("setsid", ["-w", process.execPath, ...STEM_CELL, ...args], { cwd: ROOT, env: { ...rest, ...env, STEM_CELL_INSTANCE: dir } });
  const json = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  return {
    dir,
    put,
    json,
    start,
    async cli(...args: string[]) {
      const r = await collect(start(...args), { timeoutMs: 60_000, label: args.join(" ") });
      return { code: r.code, out: `${r.stdout}${r.stderr}` };
    },
  };
}

async function until<T>(what: string, look: () => T | undefined, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const seen = look();
    if (seen) return seen;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${what} did not happen in ${ms / 1000}s`);
}

test("the whole way: asked in the chat, sent by a pressed button, and a receipt of how it came to that", { skip: noPython }, async (t) => {
  const tg = await telegram(t);
  const m = machine(t, { ...GRANTS, sandbox: { mode: canJail() ? "bwrap" : "off" } }, { TELEGRAM_API_BASE: tg.url });
  m.put(".env", "TELEGRAM_BOT_TOKEN=111:bot\nMAIL_PASSWORD=not-a-real-one\n");
  m.put("mail.json", { messages: [] });
  m.put("out/config/cells/mail-gateway.json", { enabled: true, fixture: join(m.dir, "mail.json"), imapHost: "x", smtpHost: "x", user: "firm@example.com" });
  const own = await m.cli("place", "add", "owner", "telegram", String(OWNER), "--own");
  assert.equal(own.code, 0, own.out);
  assert.match(own.out, /owner: chat 7 in Telegram\. It is you: nothing is asked.*asked there, with a button for each answer/s);
  assert.match((await m.cli("place", "add", "anna", "mail", "anna@example.com")).out, /A person sees a letter first when nobody vouches/);

  const queue = m.start("pump", "--stay");
  t.after(() => void queue.kill("SIGTERM"));
  await m.cli("tick", "task.demo.letter_wanted", "--period", "none"); // no `to`: it stops and tells the owner's page
  const wrote = await m.cli("run", "writer", "--json", '{"to":"anna"}');
  assert.equal(wrote.code, 0, wrote.out);
  const question = await until("the question", () => tg.said.find((s) => s.text.startsWith("Send this?")));
  assert.equal(question.chat_id, OWNER);
  assert.match(question.text, /^Send this\? To: anna\n\nWritten by: writer\nSubject: Your order\n\nDear Anna, it is ready\.\n\nNobody has checked its content/);
  const outbox = join(m.dir, "out/cells/mail-gateway/outbox.jsonl");
  assert.ok(!existsSync(outbox), "nobody has said yes");

  tg.press(question, "send");
  await m.cli("tick", "task.comms.poll_due", "--period", "none");
  await until("the letter", () => existsSync(outbox) && existsSync(join(m.dir, "out/receipts")));
  const { to, subject, text } = JSON.parse(readFileSync(outbox, "utf8")) as Record<string, string>;
  assert.deepEqual([to, subject, text], ["anna@example.com", "Your order", "Dear Anna, it is ready."]);
  const list = await m.cli("receipts");
  assert.match(list.out, /→ anna@example\.com {2}· roman said yes at .*, heard by human-inbox/, list.out);
  const one = await m.cli("receipts", /([0-9a-f]{10}) /.exec(list.out)![1]!);
  assert.match(one.out, /Dear Anna, it is ready\.[^]*how it came to this:\n(.*writer .*\n)(.*courier .*\n)(.*human-inbox .*\n)+(.*telegram-gateway .*\n)?(.*\n)*.*courier .*\n.*mail-gateway /);
  assert.match((await m.cli("health", "courier")).out, /the address book has owner, anna/);
});

test("a place is added, looked at and removed, and a mistake changes nothing", async (t) => {
  const m = machine(t, { enabled: false }); // as an install leaves it: whoever is needed is switched on
  const book = "out/config/cells/courier.json";
  const [empty, refused, wrong, odd] = await Promise.all([
    m.cli("place"),
    m.cli("place", "add", "anna", "mail", "anna@example.com"),
    m.cli("place", "add", "anna", "mail", "anna", "--allow", "external.send"),
    m.cli("place", "add", "anna", "fax", "1"),
  ]);
  assert.match(empty.out, /address book is empty/);
  assert.match(refused.out, /courier stays off.*--allow external\.send {6}it may send letters and messages to other people/s);
  assert.match(wrong.out, /places\.anna: mail is an address/);
  assert.match(odd.out, /"fax" is no kind of place/);
  assert.ok(!existsSync(join(m.dir, book)));

  const added = await m.cli("place", "add", "anna", "mail", "anna@example.com", "--allow", "external.send", "--ask", "never", "--hold", "0");
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /Nobody is asked; a letter leaves at once.*wait until mail-gateway is on/s);
  assert.deepEqual(m.json(book), { places: { anna: { mail: "anna@example.com", ask: "never", holdMinutes: 0 } }, enabled: true });
  assert.deepEqual(m.json("out/config/cells/human-inbox.json"), { enabled: true }, "whoever is asked before a letter leaves is asked by somebody");
  const [again, noChat, noService] = await Promise.all([
    m.cli("place", "add", "anna", "mail", "b@example.com"),
    m.cli("place", "add", "owner", "telegram", "7"),
    m.cli("place", "add", "team", "slack/post", "--args", '{"text":"{{text}}"}'),
  ]);
  assert.match(again.out, /in the address book already/);
  assert.match(noChat.out, /a bot is needed first.*stem-cell secret TELEGRAM_BOT_TOKEN/);
  assert.match(noService.out, /"slack" is not connected: stem-cell connect add slack/);
  assert.match((await m.cli("place", "remove", "anna")).out, /not in the address book any more/);
  assert.deepEqual(m.json(book).places, {});
});

test("without a page and without a chat a question is read and answered at the terminal", async (t) => {
  const m = machine(t, { enabled: false });
  assert.equal((await m.cli("place", "add", "anna", "mail", "anna@example.com", "--allow", "external.send")).code, 0);
  await m.cli("run", "courier", "--json", JSON.stringify({ to: "anna", text: "Dear Anna,\nit is ready." }));
  await m.cli("pump", "human-inbox");
  const waits = (await m.cli("inbox")).out;
  assert.match(waits, /│ Dear Anna,\n {3}│ it is ready\./, "nobody can say yes to words that are not shown");
  const id = /an answer: stem-cell inbox (letter:\w+) send/.exec(waits)![1]!;
  const [nobody, odd, wordless] = await Promise.all([m.cli("inbox", "letter:none", "send"), m.cli("inbox", id, "maybe"), m.cli("inbox", id, "correct")]);
  assert.match(nobody.out, /no question "letter:none" is waiting/);
  assert.match(odd.out, /what is the answer\? stem-cell inbox letter:\w+ send \| correct \| no/);
  assert.match(wordless.out, /"correct" needs your words/);
  const said = await m.cli("inbox", id, "correct", "Dear Anna, tomorrow.");
  assert.equal(said.code, 0, said.out);
  assert.match((await m.cli("inbox")).out, /nothing is waiting for a person/);
  assert.match((await m.cli("inbox", id, "no")).out, /no question .* is waiting/, "an answer is given once");
  await m.cli("pump", "courier");
  await m.cli("pump", "human-inbox");
  assert.match((await m.cli("inbox")).out, /│ Dear Anna, tomorrow\./, "corrected words are shown again before they leave");
});

test("the owner's chat is found by the owner's own word to the bot, and that word is no order to the workers", async (t) => {
  const tg = await telegram(t);
  process.env.TELEGRAM_API_BASE = tg.url;
  t.after(() => void delete process.env.TELEGRAM_API_BASE);
  const { findChat } = await import("../cli/place.js");
  const heard: string[] = [];
  const who = { tell: (l: string) => void heard.push(l), yes: async (q: string) => (heard.push(q), q.includes("@roman")) } as unknown as Person;
  const message = (id: number, username: string, type = "private") => ({ message: { message_id: id, date: 1, text: "hello", chat: { id, type }, from: { id, username } } });
  tg.does(message(-5, "somebody", "group"));
  tg.does(message(6, "stranger"));
  tg.does(message(OWNER, "roman"));
  assert.equal(await findChat(who, "111:bot"), OWNER);
  assert.deepEqual(heard, ["Now write any word to @firm_bot in Telegram. I wait for two minutes.", '@stranger wrote "hello". Is that you?', '@roman wrote "hello". Is that you?']);
  assert.equal(await findChat(who, "111:bot", 1), OWNER, "the stand-in keeps everything; the real service forgets what was read");
});
