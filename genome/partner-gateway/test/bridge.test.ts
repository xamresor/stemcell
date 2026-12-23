// Two firms, each with a machine. What must hold: an order is made of what was signed and of nothing else, it counts
// once however often it comes, and nobody but a partner is heard.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext } from "@stem-cell/cell";
import { bridge, short, type World } from "../steps/bridge.js";
import { readBook } from "../steps/book.js";
import { carry, type Said } from "../steps/carry.js";
import { inWords } from "../steps/in-words.js";
import { cardFor, nameFor, pack, publicKeyOf, receiptFor, unpack } from "../steps/parcel.js";
import { Shelf } from "../steps/shelf.js";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const [HOUR, DAY] = [3_600_000, 86_400_000];
const secret = (): string => generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!;
const [BAKERY, MILL, THIEF] = [secret(), secret(), secret()];
const ORDER = { number: "17", lines: [{ item: "flour", quantity: 20 }] };
const LOW = { level: "low" as const, reasons: ["cell:writer"] };

interface Emitted {
  type: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  after_ms?: number;
  trace?: string;
}

/** A machine with a gateway: what it hears, and what stays on its shelf. */
function machine(own: string, partners: Record<string, unknown>, o: { door?: World["carry"]; config?: Record<string, unknown> } = {}) {
  const cellOut = mkdtempSync(join(tmpdir(), "partner-"));
  const nobody: World["carry"] = () => Promise.reject(new Error("nothing should go over HTTP here"));
  let n = 0;
  const hears = async (type: string, input: Record<string, unknown>, more: { at?: number; key?: string; trace?: string } = {}) => {
    const key = more.key ?? `m${++n}`;
    const ctx = { runId: `r-${key}`, messageKey: key, cell: "partner-gateway", type, input, state: {}, spent: 0, source: "x", trace: more.trace ?? "t1", trust: LOW, config: { me: { name: "Us" }, partners, confirmHours: 24, ...o.config }, paths: { cellOut } } as unknown as StepContext;
    const r = await bridge(ctx, { secret: own, nowMs: more.at ?? NOW, carry: o.door ?? nobody });
    return { ...r, emit: (r.output as { emit?: Emitted[] } | undefined)?.emit ?? [] };
  };
  return { hears, shelf: new Shelf(cellOut), done: () => rmSync(cellOut, { recursive: true, force: true }) };
}
type Machine = ReturnType<typeof machine>;

const order = (m: Machine, over: Record<string, unknown> = {}, o: Parameters<Machine["hears"]>[2] = {}) => m.hears("task.partner.send_requested", { partner: "mill", kind: "order", body: ORDER, text: "order:\n  number: 17", ...over }, o);
const asMill = { mill: { key: publicKeyOf(MILL), firm: "Mill Ltd", mail: "mill@example.com" } };
const asBakery = (takes: string[] = ["order"]) => ({ bakery: { key: publicKeyOf(BAKERY), firm: "Bakery Ltd", mail: "orders@bakery.example", takes } });
const mailFrom = (e: Emitted, id = "<1@x>") => ({ source: "partner:x", message_id: id, from_email: "x@example.com", attachments: e.payload.attachments });

test("by mail: the order arrives as a table, the receipt goes back, and both keep both signatures", async () => {
  const [bakery, mill] = [machine(BAKERY, asMill), machine(MILL, asBakery())];
  const { emit: [letter, note] } = await order(bakery, { subject: "Order 17", approved: { by: "anna" } });
  assert.deepEqual([letter!.type, letter!.payload.to, letter!.payload.subject, letter!.payload.approved], ["task.comms.mail_send_requested", "mill@example.com", "Order 17", { by: "anna" }]);
  assert.match(letter!.payload.text as string, /^order:\n {2}number: 17\n\n--\nThe attachment is for the Stem Cell of Mill Ltd\. It says the same, signed by the machine of Us \([0-9a-f-]{19}\)\.$/);
  assert.deepEqual([note!.type, note!.after_ms], ["task.partner.receipt_due", DAY]);

  const got = await mill.hears("task.comms.mail_feed", mailFrom(letter!));
  assert.deepEqual(got.emit.map((e) => e.type), ["task.comms.mail_send_requested", "task.partner.came"]);
  const { id, ...said } = got.emit[1]!.payload;
  assert.deepEqual(said, { partner: "bakery", kind: "order", order: ORDER, at: new Date(NOW).toISOString() });
  assert.deepEqual(got.trust, { level: "low", reasons: ["partner:bakery"] }, "signed is not the same as true");

  const back = await bakery.hears("task.comms.mail_feed", mailFrom(got.emit[0]!));
  assert.deepEqual(back.emit, [], "nobody signs for a receipt");
  const [here, there] = [bakery.shelf.read(id)!, mill.shelf.read(id)!];
  assert.equal(here.parcel, there.parcel);
  assert.equal(here.receipt, there.receipt);
  assert.equal(unpack(here.receipt!).from, publicKeyOf(MILL));
  assert.deepEqual((await bakery.hears("task.partner.receipt_due", note!.payload, { at: NOW + DAY })).needsHuman, undefined);
  bakery.done();
  mill.done();
});

test("the answer names the order and goes on with its story", async () => {
  const [bakery, mill] = [machine(BAKERY, { mill: { ...asMill.mill, takes: ["invoice"] } }), machine(MILL, asBakery())];
  const sent = await order(bakery, {}, { trace: "the order" });
  const { id } = (await mill.hears("task.comms.mail_feed", mailFrom(sent.emit[0]!))).emit[1]!.payload;
  const invoice = await mill.hears("task.partner.send_requested", { partner: "bakery", kind: "invoice", body: { total: "24.00" }, answers: id });
  const came = (await bakery.hears("task.comms.mail_feed", mailFrom(invoice.emit[0]!), { trace: "some mail" })).emit[1]!;
  assert.deepEqual([came.type, came.trace, came.payload.answers, came.payload.invoice], ["task.partner.came", "the order", id, { total: "24.00" }]);

  const foreign = await mill.hears("task.partner.send_requested", { partner: "bakery", kind: "invoice", body: { total: "9.00" }, answers: nameFor("never seen") });
  const odd = (await bakery.hears("task.comms.mail_feed", mailFrom(foreign.emit[0]!))).emit[1]!;
  assert.deepEqual([odd.trace, "answers" in odd.payload], [undefined, false], "an answer to something that was never asked is no answer");
  bakery.done();
  mill.done();
});

test("over HTTP: one step, and the receipt is checked before anybody relies on it", async () => {
  const door = { mill: { ...asMill.mill, url: "https://mill.example/partner" } };
  const seen: string[] = [];
  const answers = (how: (parcel: string) => Said): World["carry"] => async (url, _id, parcel) => (seen.push(url), how(parcel));
  const good = machine(BAKERY, door, { door: answers((p) => ({ receipt: receiptFor(p, new Date(NOW).toISOString(), MILL) })) });
  const r = await order(good, {}, { key: "same" });
  assert.deepEqual([r.emit, r.did, seen], [[], { what: "order to a partner's machine", to: "mill (https://mill.example/partner)", content: ORDER }, ["https://mill.example/partner"]]);
  const again = await order(good, {}, { key: "same" });
  assert.deepEqual([again.emit, again.did, seen.length], [[], undefined, 1], "it has been signed for, so it does not go again");
  good.done();

  for (const wrong of [
    (p: string) => receiptFor(p, new Date(NOW).toISOString(), THIEF),
    (p: string) => receiptFor(pack({ ...unpack(p), body: { number: "18" } }, BAKERY), new Date(NOW).toISOString(), MILL),
    (p: string) => p,
  ]) {
    const m = machine(BAKERY, door, { door: answers((p) => ({ receipt: wrong(p) })) });
    assert.match((await order(m)).needsHuman ?? "", /is not the machine of mill/);
    assert.equal(m.shelf.all()[0]!.receipt, undefined);
    m.done();
  }
});

test("a partner's machine that is off is tried later and later, with the same parcel, and after a day a person hears of it", async () => {
  const went: string[] = [];
  const bakery = machine(BAKERY, { mill: { ...asMill.mill, url: "https://mill.example" } }, { door: async (_u, _i, parcel) => (went.push(parcel), { later: "connect ECONNREFUSED" }) });
  let { emit, needsHuman } = await order(bakery, { approved: { rule: "mill: nobody is asked" } });
  const waits: number[] = [];
  let at = NOW;
  while (!needsHuman) {
    const [note] = emit;
    assert.deepEqual(note!.payload.approved, { rule: "mill: nobody is asked" }, "whoever allowed it stands in the receipt of the try that worked");
    waits.push(note!.after_ms! / 60_000);
    at += note!.after_ms!;
    ({ emit, needsHuman } = await bakery.hears("task.partner.receipt_due", note!.payload, { at }));
  }
  assert.deepEqual(waits.slice(0, 5), [1, 4, 16, 60, 60]);
  assert.equal(new Set(went).size, 1);
  assert.match(needsHuman, /^the order [0-9a-f]{8} to mill: nobody has answered at https:\/\/mill\.example for 24 hours \(connect ECONNREFUSED\)\. It is kept, and goes once more with: stem-cell partner again [0-9a-f]{8}$/);
  const [id] = bakery.shelf.all().map((k) => k.id);
  const more = await bakery.hears("task.partner.send_requested", { again: id }, { at });
  assert.equal(more.emit[0]!.after_ms, 60_000, "by hand it begins anew");
  assert.equal(new Set(went).size, 1);
  bakery.done();
});

test("a machine that says no is not asked again, and its words come to the owner", async () => {
  const bakery = machine(BAKERY, { mill: { ...asMill.mill, url: "https://mill.example" } }, { door: async () => ({ refused: "this key is not in our book" }) });
  assert.match((await order(bakery)).needsHuman ?? "", /their machine did not take it, and said "this key is not in our book"/);
  bakery.done();
});

test("a mail that nobody has signed for in a day is shown to a person, and can be sent once more", async () => {
  const bakery = machine(BAKERY, asMill);
  const { emit: [letter, note] } = await order(bakery);
  assert.match((await bakery.hears("task.partner.receipt_due", note!.payload, { at: NOW + DAY })).needsHuman ?? "", /sent by mail on 2026-12-23, and in 24 hours their machine has not signed for it/);
  const [once] = (await bakery.hears("task.partner.send_requested", { again: bakery.shelf.all()[0]!.id })).emit;
  assert.deepEqual(once!.payload, letter!.payload);
  assert.notEqual(once!.idempotency_key, letter!.idempotency_key, "or the queue would take it for the first one");
  bakery.done();
});

test("nobody but a partner is heard, and nothing that is meant for somebody else", async () => {
  const mill = machine(MILL, asBakery());
  const at = new Date(NOW).toISOString();
  const parcel = (over: Partial<Parameters<typeof pack>[0]>, by = BAKERY) => pack({ id: nameFor("x"), to: publicKeyOf(MILL), at, kind: "order", body: ORDER, ...over }, by);
  const says = async (text: string) => (await mill.hears("task.partner.parcel_came", { parcel: text })).needsHuman ?? "nothing";
  assert.match(await says(parcel({}, THIEF)), /signed with a key that is not in the book \([0-9a-f-]{19}\)\. Nothing was done with it/);
  assert.match(await says(parcel({ to: publicKeyOf(THIEF) })), /is meant for another machine/);
  assert.match(await says(parcel({}).slice(0, -4)), /the signature is not of the key|no parcel of Stem Cell/);
  assert.match(await says(cardFor({ name: "Bakery", mail: "new@bakery.example" }, at, BAKERY)), /sent a new card/);
  assert.equal(mill.shelf.all().length, 0);
  await mill.hears("task.partner.parcel_came", { parcel: parcel({}) });
  assert.match(await says(parcel({ body: { number: "17", lines: [{ item: "flour", quantity: 2000 }] } })), /two different parcels under one name/);
  assert.deepEqual((await mill.hears("task.comms.mail_feed", { source: "getapro", text: "a new job" })).emit, [], "and mail for another worker is left to it");
  const stray = receiptFor(pack({ id: nameFor("y"), to: publicKeyOf(BAKERY), at, kind: "order", body: {} }, MILL), at, BAKERY);
  assert.deepEqual((await mill.hears("task.partner.parcel_came", { parcel: stray })).emit, [], "a receipt for something that never left");
  mill.done();
});

test("what the owner has not allowed waits for a word, and so does something old", async () => {
  const mill = machine(MILL, asBakery([]), { config: { language: "ru" } });
  const bakery = machine(BAKERY, asMill);
  const [letter] = (await order(bakery)).emit;
  const [, question] = (await mill.hears("task.comms.mail_feed", mailFrom(letter!))).emit;
  assert.deepEqual([question!.type, question!.payload.title, question!.payload.options], ["task.human.decision_requested", "От bakery пришло «order». Отдать работникам?", ["give", "leave"]]);
  assert.match(question!.payload.detail as string, /^number: 17\nlines:\n {2}- item: flour\n {4}quantity: 20\n\n.*stem-cell partner takes bakery order$/);
  const decides = (chose: string, key: string) => mill.hears("task.human.decided", { chose, subject: question!.payload.subject }, { key });
  const yes = await decides("give", "yes");
  assert.deepEqual(yes.emit.map((e) => [e.type, e.payload.order]), [["task.partner.came", ORDER]]);
  assert.deepEqual(yes.trust, { level: "low", reasons: ["partner:bakery"] }, "a yes makes it no truer");
  assert.deepEqual((await decides("give", "yes")).emit, yes.emit, "the same message run again says the same");
  assert.deepEqual((await decides("give", "another")).emit, [], "and a second yes gives nothing");
  assert.deepEqual((await mill.hears("task.human.decided", { chose: "give", subject: { kind: "letter", letter: "x" } })).emit, []);

  const late = machine(MILL, asBakery());
  const old = await late.hears("task.comms.mail_feed", mailFrom(letter!), { at: NOW + 31 * DAY });
  assert.equal(old.emit[1]!.type, "task.human.decision_requested");
  assert.match(old.emit[1]!.payload.detail as string, /written on 2026-12-23, so it may be out of date/);
  for (const m of [mill, bakery, late]) m.done();
});

test("a parcel that comes again is signed for again and counts once, even years later", async () => {
  const [bakery, mill] = [machine(BAKERY, asMill), machine(MILL, asBakery())];
  const [letter] = (await order(bakery)).emit;
  const first = await mill.hears("task.comms.mail_feed", mailFrom(letter!), { key: "a" });
  assert.deepEqual((await mill.hears("task.comms.mail_feed", mailFrom(letter!), { key: "a", at: NOW + HOUR })).emit, first.emit, "the process died: the same message, the same words");
  const again = await mill.hears("task.comms.mail_feed", mailFrom(letter!, "<2@x>"), { key: "b", at: NOW + 700 * DAY });
  assert.deepEqual(again.emit.map((e) => e.type), ["task.comms.mail_send_requested"]);
  assert.deepEqual(again.emit[0]!.payload.attachments, first.emit[0]!.payload.attachments);
  bakery.done();
  mill.done();
});

test("a trial is signed for and goes to nobody", async () => {
  const [bakery, mill] = [machine(BAKERY, asMill), machine(MILL, asBakery([]))];
  const [letter] = (await order(bakery, { kind: "hello", body: { text: "Is anybody there?" }, text: undefined })).emit;
  assert.match(letter!.payload.text as string, /^hello:\n {2}text: Is anybody there\?\n/);
  assert.deepEqual((await mill.hears("task.comms.mail_feed", mailFrom(letter!))).emit.map((e) => e.type), ["task.comms.mail_send_requested"]);
  bakery.done();
  mill.done();
});

test("without a key, without the partner, with a body that is no table: nothing leaves, and the reason is said", async () => {
  const m = machine(BAKERY, asMill);
  assert.match((await order(m, { partner: "mil" })).needsHuman ?? "", /"mil" is no partner of this machine.*It has mill/);
  assert.match((await order(m, { kind: "Order" })).needsHuman ?? "", /no name for a kind/);
  assert.match((await order(m, { body: "20 bags" })).needsHuman ?? "", /something is missing in this parcel/);
  assert.match((await order(m, { answers: "17" })).needsHuman ?? "", /something is missing in this parcel/);
  assert.match((await order(machine("", asMill))).needsHuman ?? "", /has no key yet.*stem-cell partner card/);
  assert.match((await order(machine("abc", asMill))).needsHuman ?? "", /not a key of this kind/);
  assert.deepEqual(m.shelf.all(), []);
  m.done();
});

test("the book is read strictly", () => {
  const key = publicKeyOf(MILL);
  for (const [bad, why] of [
    [{ mill: { key, mail: "a@b.lv", tkes: ["order"] } }, /partners\.mill: does not know "tkes"/],
    [{ mill: { key: "abc", mail: "a@b.lv" } }, /43 characters/],
    [{ mill: { key } }, /needs a mail address or the url/],
    [{ mill: { key, url: "http://mill.example" } }, /Use https/],
    [{ mill: { key, url: "file:///etc/passwd" } }, /web address/],
    [{ mill: { key, mail: "a@b.lv", takes: ["partner"] } }, /list of kinds/],
    [{ mill: { key, mail: "a@b.lv" }, thief: { key, mail: "c@d.lv" } }, /partners\.thief: has the same key as mill/],
    [[], /must be a table/],
  ] as const) assert.throws(() => readBook(bad), why);
  assert.deepEqual([...readBook({ mill: { key, url: "http://192.168.0.7:8897", firm: "Mill Ltd" } }).values()], [{ name: "mill", firm: "Mill Ltd", key, takes: [], url: "http://192.168.0.7:8897" }]);
});

test("in words nothing is left out, and nothing can pretend to be a line of its own", () => {
  assert.equal(inWords({ number: 17, lines: [{ item: "flour", quantity: 20 }, { item: "salt" }], tags: ["a", "b"], none: [], paid: false }), "number: 17\nlines:\n  - item: flour\n    quantity: 20\n  - item: salt\ntags:\n  - a\n  - b\nnone: []\npaid: false");
  assert.equal(inWords({ note: "ok\ntotal: 5" }), 'note: "ok\\ntotal: 5"');
  assert.equal(inWords({ note: "5\u202E00", empty: "", wide: " x" }), 'note: "5\\u{202e}00"\nempty: ""\nwide: " x"');
  assert.equal(inWords(["\u200b", "\u200b"]), '- "\\u{200b}"\n- "\\u{200b}"');
});

// ── the way over HTTP, with a real server ─────────────────────────────────────
async function served(listener: RequestListener, use: (url: string) => Promise<void>): Promise<void> {
  const server = createServer(listener);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}
const json = (status: number, body: unknown): RequestListener => (_req, res) => void res.writeHead(status, { "content-type": "application/a2a+json" }).end(JSON.stringify(body));

test("it goes as a message of A2A, and comes back as one", async () => {
  let heard: IncomingMessage | undefined;
  let body = "";
  const answer = json(200, { message: { messageId: "r", role: "ROLE_AGENT", parts: [{ text: "hi" }, { text: "a.b.c", mediaType: "application/jose" }] } });
  await served((req, res) => {
    heard = req.on("data", (part) => (body += String(part))).on("end", () => answer(req, res));
  }, async (url) => assert.deepEqual(await carry(`${url}/`, "id1", "x.y.z"), { receipt: "a.b.c" }));
  assert.deepEqual([heard!.url, heard!.headers["content-type"], heard!.headers["a2a-version"]], ["/message:send", "application/a2a+json", "1.0"]);
  assert.deepEqual(JSON.parse(body), { message: { messageId: "id1", role: "ROLE_USER", parts: [{ text: "x.y.z", mediaType: "application/jose" }] } });
});

test("no is no, and trouble is trouble", async () => {
  const says = async (listener: RequestListener): Promise<Said> => {
    let said: Said | undefined;
    await served(listener, async (url) => void (said = await carry(url, "i", "p", 400)));
    return said!;
  };
  assert.deepEqual(await says(json(403, { error: { code: 403, message: "not in our book\u001b[31m" } })), { refused: "not in our book [31m" });
  assert.deepEqual(await says(json(404, "x")), { refused: "it answered 404" });
  assert.deepEqual(await says(json(200, { ok: true })), { refused: "what answers there gives no receipt, so it is no door of Stem Cell" });
  assert.deepEqual(await says(json(200, null)), { refused: "what answers there gives no receipt, so it is no door of Stem Cell" });
  assert.deepEqual(await says(json(503, {})), { later: "it answered 503" });
  assert.deepEqual(await says(json(429, {})), { later: "it answered 429" });
  assert.match(JSON.stringify(await says((_q, res) => void res.writeHead(302, { location: "http://127.0.0.1:1/" }).end())), /later.*redirect/);
  assert.match(JSON.stringify(await says((_q, res) => void res.writeHead(200).end("x".repeat(30_000)))), /later.*far too long/);
  assert.match(JSON.stringify(await says(() => undefined)), /later.*(timeout|aborted)/i);
  assert.match(JSON.stringify(await carry("http://127.0.0.1:1", "i", "p")), /later.*ECONNREFUSED|bad port/);
});

test("a short name of a parcel is enough for a person", () => assert.equal(short(nameFor("x")).length, 8));
