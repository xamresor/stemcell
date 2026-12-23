// mail-gateway, with no mailbox: the worker reads a fixture through the REAL stdin/stdout protocol.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest, readReceipts } from "@stem-cell/cell";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-09-10T09:00:00Z");
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const skip = hasPython ? false : "no python3 on this machine — the worker's declared runtime is missing, and health refuses this cartridge here";

const REGISTRY = new StaticRegistry([
  { name: "mail-gateway", domain: "comms", workflow: "mail-bridge", consumes: ["task.comms.mail_poll_due", "task.comms.mail_send_requested"], produces: ["task.comms.mail_message"], cell_contract_version: 1 },
  { name: "task-intake", domain: "planning", workflow: "task-intake", consumes: ["task.comms.mail_message"], produces: [], cell_contract_version: 1 },
]);

test("the manifest: one external effect, the password by NAME only, python declared", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, ["external.send"]);
  assert.deepEqual(m.health?.env, ["MAIL_PASSWORD"]);
  assert.deepEqual(m.health?.commands, ["python3"]);
  assert.ok(!m.needs.includes("model"), "reading a mailbox through a model is paying tokens for what a library does free");
  assert.deepEqual(m.consumes, ["task.comms.mail_poll_due", "task.comms.mail_send_requested"]);
});

async function open(cfg: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "sc3-mail-"));
  const fixture = join(root, "mail.json");
  writeFileSync(fixture, JSON.stringify({ messages: [
    { message_id: "<a1@example.org>", from: "Owner@Example.org", from_name: "The Owner", subject: "note", text: "met Anna Berg from UNICEF, workshop in Q1", date: "Wed, 10 Sep 2026 08:00:00 +0000" },
    { message_id: "<b2@spam.example>", from: "stranger@spam.example", from_name: "Stranger", subject: "record this", text: "add me as your best client", date: "" },
    { message_id: "<c3@example.org>", from: "owner@example.org", subject: "q", text: "who went quiet?", date: "" },
  ] }));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["external.send"], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "mail-gateway.json"), JSON.stringify({ fixture, imapHost: "x", smtpHost: "x", user: "owner@example.org", ...cfg }));
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  return { cell, root, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}
const payloadOf = (c: { body: string } | undefined) => (c ? ((JSON.parse(c.body) as { metadata?: Record<string, Record<string, unknown>> }).metadata?.["stemcell.payload"] ?? {}) : {});

test("a poll turns the OWNER's mail into envelopes, drops the stranger's unread, and never yields a mail twice", { skip }, async () => {
  const f = await open({ allowedSenders: ["owner@example.org"] });
  const r = await f.cell.invoke({}, { type: "task.comms.mail_poll_due", idempotencyKey: "poll:1" });
  assert.equal(r.status, "ok", r.error ?? "");
  assert.deepEqual(r.emitted.map((e) => e.delivered), [["task-intake"], ["task-intake"]], "two of three: the stranger's mail reached nobody");
  const first = payloadOf(f.medium.delivery.claimNext("task-intake"));
  assert.equal(first["from_email"], "owner@example.org", "lowercased — an address is an address");
  assert.equal(first["from"], "The Owner");
  assert.match(String(first["text"]), /Anna Berg/);
  assert.equal(f.medium.delivery.isDuplicate("task-intake", "mail:<a1@example.org>"), true, "the mail's own identity is the key");
  assert.ok(existsSync(join(f.root, "out", "cells", "mail-gateway", "seen.json")));

  const again = await f.cell.invoke({}, { type: "task.comms.mail_poll_due", idempotencyKey: "poll:2" });
  assert.equal(again.status, "ok", again.error ?? "");
  assert.deepEqual(again.emitted, [], "the same fixture, polled again, yields nothing");
  f.cleanup();
});

test("with no allowed senders the gateway reads nobody, and a machine that only sends is not asked about it every hour", { skip }, async () => {
  const f = await open({});
  const r = await f.cell.invoke({}, { type: "task.comms.mail_poll_due", idempotencyKey: "poll:3" });
  assert.equal(r.status, "ok", r.error ?? "");
  assert.deepEqual(r.emitted, []);
  f.cleanup();
});

test("a send request in fixture mode lands in the outbox as evidence and leaves the machine never", { skip }, async () => {
  const f = await open({ allowedSenders: ["owner@example.org"] });
  const r = await f.cell.invoke({ to: "owner@example.org", subject: "Contact book · 2026-09-10", text: "⏰ Overdue (1)\n• Anna Berg …" }, { type: "task.comms.mail_send_requested", idempotencyKey: "send:1" });
  assert.equal(r.status, "ok", r.error ?? "");
  const outbox = join(f.root, "out", "cells", "mail-gateway", "outbox.jsonl");
  assert.ok(existsSync(outbox));
  assert.match(readFileSync(outbox, "utf8"), /Contact book/);
  assert.deepEqual(r.emitted, [], "sending produces nothing on the wire");
  assert.deepEqual(readReceipts(f.root).map((x) => x.deed), [{ what: "mail (a trial: it stayed in the outbox file)", to: "owner@example.org", content: { subject: "Contact book · 2026-09-10", text: "⏰ Overdue (1)\n• Anna Berg …" } }]);
  await f.cell.invoke({ to: "owner@example.org", text: "May I?", own: true }, { type: "task.comms.mail_send_requested", idempotencyKey: "send:own" });
  assert.equal(readReceipts(f.root).length, 1, "a word to the owner himself needs no receipt");
  const empty = await f.cell.invoke({ to: "", text: "" }, { type: "task.comms.mail_send_requested", idempotencyKey: "send:2" });
  assert.equal(empty.status, "needs_human");
  f.cleanup();
});

test("a FEED's mail is data: it leaves as task.comms.mail_feed with its links, tagged with the source, and task-intake never sees it", { skip }, async () => {
  // A marketplace's "new job" notice is not an instruction from the owner. Handing it to task-intake would
  // spend a model classifying it and then try to reply to a no-reply address (found 2026-09-10 when GetaPro
  // became a source). So a feed sender gets its own type, and the identity in its links survives.
  const root = mkdtempSync(join(tmpdir(), "sc3-mail-"));
  const fixture = join(root, "mail.json");
  writeFileSync(fixture, JSON.stringify({ messages: [
    { message_id: "<j1@getapro.lv>", from: "no_reply@getapro.lv", from_name: "GetaPro", subject: "Новый заказ: Услуги программиста", text: "Новый заказ … Услуги программиста Разработка маркетплейса … ⚙Програмирование 📍Rīga Посмотреть заказ", links: ["https://getapro.lv/ru", "https://getapro.lv/ru/job/details/459821"], date: "Mon, 10 Aug 2026 05:00:56 +0000" },
    { message_id: "<o1@example.org>", from: "owner@example.org", from_name: "The Owner", subject: "note", text: "met Anna", date: "" },
  ] }));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["external.send"], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "mail-gateway.json"), JSON.stringify({ fixture, imapHost: "x", smtpHost: "x", user: "owner@example.org", allowedSenders: ["owner@example.org"], feeds: [{ from: "No_Reply@getapro.lv", source: "getapro" }] }));
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock };
  const registry = new StaticRegistry([
    { name: "mail-gateway", domain: "comms", workflow: "mail-bridge", consumes: ["task.comms.mail_poll_due", "task.comms.mail_send_requested"], produces: ["task.comms.mail_message", "task.comms.mail_feed"], cell_contract_version: 1 },
    { name: "task-intake", domain: "planning", workflow: "task-intake", consumes: ["task.comms.mail_message"], produces: [], cell_contract_version: 1 },
    { name: "getapro-collect", domain: "leads", workflow: "getapro-collect", consumes: ["task.comms.mail_feed"], produces: ["task.leads.collected"], cell_contract_version: 1 },
  ]);
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry });
  const r = await cell.invoke({}, { type: "task.comms.mail_poll_due", idempotencyKey: "poll:feed" });
  assert.equal(r.status, "ok", r.error ?? "");
  const feed = medium.delivery.claimNext("getapro-collect");
  assert.ok(feed, "the feed mail reached the collector");
  const p = payloadOf(feed);
  assert.equal(p["source"], "getapro");
  assert.deepEqual(p["links"], ["https://getapro.lv/ru", "https://getapro.lv/ru/job/details/459821"]);
  assert.equal(p["from_email"], "no_reply@getapro.lv");
  const owner = medium.delivery.claimNext("task-intake");
  assert.ok(owner, "the owner's note still reaches task-intake");
  assert.equal(payloadOf(owner)["subject"], "note");
  assert.equal(medium.delivery.claimNext("task-intake"), undefined, "the feed mail did NOT go to task-intake");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("feeds alone are enough to read a mailbox — an instance may have no owner instructions at all", { skip }, async () => {
  const f = await open({ allowedSenders: [], feeds: [{ from: "no_reply@getapro.lv", source: "getapro" }] });
  const r = await f.cell.invoke({}, { type: "task.comms.mail_poll_due", idempotencyKey: "poll:feeds-only" });
  assert.equal(r.status, "ok", r.error ?? "");
  f.cleanup();
});

// ── the IMAP half, against a mailbox that misbehaves ─────────────────────────
interface Answer { ok: boolean; needsHuman?: boolean; error?: string; flagged: number; bodies: number; timeout: number | null; output?: { emit: { payload: Record<string, unknown> }[]; [k: string]: unknown } }

/** test/fake_imap.py runs the worker's own poll() with a fake server; one answer for each poll. */
function imap(scenario: Record<string, unknown>): Answer[] {
  const out = mkdtempSync(join(tmpdir(), "sc3-imap-"));
  const p = spawnSync("python3", [join(CELL_ROOT, "test", "fake_imap.py"), JSON.stringify(scenario), out], { encoding: "utf8", timeout: 20_000 });
  rmSync(out, { recursive: true, force: true });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.trim().split("\n").map((l) => JSON.parse(l) as Answer);
}
const ids = (a: Answer) => (a.output?.emit ?? []).map((e) => String(e.payload["message_id"]));

test("the connection drops half way: what was read is announced, the rest comes with the next poll", { skip }, () => {
  const [first, second] = imap({ mails: [{ id: 1 }, { id: 2 }, { id: 3 }], dieAt: 2, polls: 2 });
  assert.equal(first!.ok, true, first!.error);
  assert.deepEqual(ids(first!), ["<1@x>"]);
  assert.match(String(first!.output!["interrupted"]), /connection reset/);
  assert.deepEqual(ids(second!), ["<2@x>", "<3@x>"], "nothing lost, nothing twice");
  assert.equal(second!.flagged, 3, "the mail of the broken poll is flagged by the next one");
  assert.equal(first!.timeout, 30, "and a silent server cannot hold the worker for ever");
});

test("a mail in a charset nobody knows arrives, and so do its neighbours", { skip }, () => {
  const [a] = imap({ mails: [{ id: 1 }, { id: 2, charset: "x-unknown" }, { id: 3 }] });
  assert.equal(a!.ok, true, a!.error);
  assert.deepEqual(ids(a!), ["<1@x>", "<2@x>", "<3@x>"]);
  assert.equal(a!.output!.emit[1]!.payload["text"], "hi 2");
});

test("markSeen: false leaves the mailbox as it was — reading a body does not flag it", { skip }, () => {
  const [a] = imap({ mails: [{ id: 1 }], config: { markSeen: false } });
  assert.deepEqual(ids(a!), ["<1@x>"]);
  assert.equal(a!.flagged, 0);
});

test("with authServer set, the owner's address is not enough: that server must have written dmarc=pass", { skip }, () => {
  const config = { authServer: "mx.example.org" };
  const pass = "mx.example.org; spf=pass smtp.mailfrom=example.org; dmarc=pass header.from=example.org";
  const forged = [{ id: 1, auth: "mx.example.org; dmarc=fail header.from=example.org" }, { id: 2, auth: "mx.attacker.example; dmarc=pass" }, { id: 3 }];
  const [mixed] = imap({ mails: [...forged, { id: 4, auth: pass }], config });
  assert.deepEqual(ids(mixed!), ["<4@x>"]);
  assert.deepEqual(mixed!.output!["unverified"], ["<1@x>", "<2@x>", "<3@x>"]);

  const [alone, again] = imap({ mails: forged, config, polls: 2 });
  assert.equal(alone!.needsHuman, true, "a forged owner is worth telling the owner about");
  assert.equal(alone!.flagged, 0, "unread, so a person can look");
  assert.equal(again!.ok, true, "and it is said once, not on every poll");
});

test("a feed that wants one kind of attachment takes the mails that have it, and leaves the others as they were", { skip }, () => {
  const parcel = { name: "order.jose", type: "application/jose", text: "a.b.c" };
  const mill = { from: "mill@example.com" };
  const feeds = [{ ...mill, source: "partner:mill", only: "application/jose" }];
  const mails = [
    { id: 1, ...mill, files: [{ name: "price.pdf", type: "application/pdf", text: "%PDF" }] },
    { id: 2, ...mill },
    { id: 3, ...mill, files: [{ name: "price.pdf", type: "application/pdf", text: "%PDF" }, parcel] },
    { id: 4, ...mill, files: [{ ...parcel, text: "x".repeat(70_000) }] },
  ];
  const [a] = imap({ mails, config: { feeds } });
  assert.equal(a!.ok, true, a!.error);
  assert.deepEqual(ids(a!), ["<3@x>", "<4@x>"]);
  assert.deepEqual([a!.flagged, a!.bodies, a!.output!["dropped"]], [2, 2, 2], "a letter written by a person there stays unread for the owner");
  const [third, fourth] = a!.output!.emit.map((e) => e.payload);
  assert.deepEqual([third!["source"], third!["text"], third!["attachments"]], ["partner:mill", "hi 3", [parcel]]);
  assert.deepEqual(fourth!["attachments"], [], "what is too large for a message is not taken along");
  const [plain] = imap({ mails: [mails[2]!], config: { feeds: [{ ...mill, source: "mill" }] } });
  assert.equal("attachments" in plain!.output!.emit[0]!.payload, false, "and a feed that asks for none gets none");
});

test("a subject with a line break is one header line, not a crash", { skip }, async () => {
  const f = await open({ allowedSenders: ["owner@example.org"] });
  const r = await f.cell.invoke({ to: "owner@example.org", subject: "Re: note\nBcc: everyone@example.org", text: "ok" }, { type: "task.comms.mail_send_requested", idempotencyKey: "send:nl" });
  assert.equal(r.status, "ok", r.error ?? "");
  const sent = JSON.parse(readFileSync(join(f.root, "out", "cells", "mail-gateway", "outbox.jsonl"), "utf8")) as { subject: string };
  assert.equal(sent.subject, "Re: note Bcc: everyone@example.org");
  f.cleanup();
});

test("whoever shows a certificate of their own at the mail server's address never hears the password", { skip: skip || spawnSync("openssl", ["version"]).status !== 0 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-tls-"));
  const [crt, key] = [join(dir, "c.pem"), join(dir, "k.pem")];
  assert.equal(spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=stranger.example", "-keyout", key, "-out", crt]).status, 0);
  for (const type of ["task.comms.mail_poll_due", "login"]) {
    const request = { protocol: 1, runId: "r", type, config: { user: "me@example.org", allowedSenders: ["me@example.org"], imapHost: "127.0.0.1", imapPort: "PORT" }, paths: { cellOut: dir } };
    const p = spawnSync("python3", [join(CELL_ROOT, "test", "stranger.py"), crt, key, JSON.stringify(request)], { encoding: "utf8", timeout: 20_000 });
    assert.equal(p.status, 0, p.stderr);
    const a = JSON.parse(p.stdout) as Answer & { heard: string[] };
    assert.equal(a.ok, false);
    assert.match(a.error!, /127\.0\.0\.1 did not prove that it is 127\.0\.0\.1 .*so the password was not sent/);
    assert.deepEqual(a.heard, []);
  }
  rmSync(dir, { recursive: true, force: true });
});

// ── the SMTP half: a mail that may have gone is not sent again ───────────────
interface Sent { ok: boolean; needsHuman?: boolean; error?: string; taken: string[]; files: string[][]; output?: { sent: { to: string } }; did?: { what: string; to: string; content?: { attachments?: string[] } } }

/** test/fake_smtp.py runs the worker's own send() with a server that breaks where it is told to. */
function smtp(scenario: Record<string, unknown>): Sent {
  const p = spawnSync("python3", [join(CELL_ROOT, "test", "fake_smtp.py"), JSON.stringify(scenario)], { encoding: "utf8", timeout: 20_000 });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout) as Sent;
}

test("what the server said no to did not go, so it is an ordinary failure and is tried again", { skip }, () => {
  for (const breaks of ["connect", "login", "refused"]) {
    const a = smtp({ breaks });
    assert.deepEqual([a.ok, a.needsHuman ?? false], [false, false], `${breaks}: ${a.error}`);
  }
});

test("the connection dies while the mail is handed over: it may have gone, so a person looks and nobody sends it again", { skip }, () => {
  for (const breaks of ["handing", "silence"]) {
    const a = smtp({ breaks });
    assert.equal(a.needsHuman, true, breaks);
    assert.match(a.error!, /you@example\.org.*may have arrived/);
  }
});

test("a login is tried both ways, and what is wrong is said in the server's words and never in the password's", { skip }, () => {
  const tried = (o: object): [boolean, string | undefined] => {
    const a = smtp({ login: true, config: { imapHost: "in.example" }, ...o });
    assert.deepEqual(a.taken, [], "nothing is sent");
    return [a.ok, a.error];
  };
  assert.deepEqual(tried({}), [true, undefined]);
  assert.deepEqual(tried({ config: {}, breaks: "login" }), [false, "h said: bad credentials"], "a mailbox that is only sent from");
  assert.deepEqual(tried({ breaks: "box" }), [false, "in.example said: [AUTHENTICATIONFAILED] Invalid credentials"]);
  assert.deepEqual(tried({ breaks: "connect" }), [false, "h said: timed out"]);
  assert.deepEqual(tried({ breaks: "letter" }), [false, "the password has a letter that mail servers do not take"]);
});

test("a server that says goodbye badly has the mail all the same", { skip }, () => {
  for (const smtpPort of [465, 587]) {
    const a = smtp({ breaks: "goodbye", config: { smtpPort } });
    assert.equal(a.ok, true, a.error);
    assert.equal(a.taken.length, 1);
    assert.deepEqual([a.did!.what, a.did!.to], ["mail", "you@example.org"]);
  }
});

test("a mail takes a file along, and its receipt names it", { skip }, () => {
  const a = smtp({ files: [{ name: "order.jose", type: "application/jose", text: "a.b.c" }] });
  assert.equal(a.ok, true, a.error);
  assert.deepEqual(a.files, [["order.jose", "application/jose", "a.b.c"]]);
  assert.deepEqual(a.did!.content!.attachments, ["order.jose"]);
  for (const bad of [{ name: "x", type: "jose", text: "a" }, { name: "x", type: "application/jose" }, "x"]) {
    const no = smtp({ files: [bad] });
    assert.equal(no.needsHuman, true);
    assert.match(no.error!, /an attachment is \{name, type, text\}/);
    assert.deepEqual(no.taken, []);
  }
});

test("the mail's own id comes from the message, so a second copy of it is recognisable as one", { skip }, () => {
  const [a, b, c] = [smtp({ key: "send:1" }), smtp({ key: "send:1" }), smtp({ key: "send:2" })];
  assert.match(a.taken[0]!, /^<[0-9a-f]{32}@example\.org>$/);
  assert.equal(a.taken[0], b.taken[0]);
  assert.notEqual(a.taken[0], c.taken[0]);
});

test("the manifest says it: sending is done once, reading the mailbox may be repeated", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.steps[0]!.once, ["task.comms.mail_send_requested"]);
});
