// The three questions after an install, typed at a real terminal (2026-12-23), and a mailbox whose servers live in this file.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TLSSocket, createServer as createTls } from "node:tls";
import { canJail } from "../../cell/src/sandbox.js";
import type { Person } from "../cli/ask.js";
import { askMailbox, lookUp, type Dns, type Login } from "../cli/mailbox.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const has = (command: string, ...args: string[]): boolean => spawnSync(command, args).status === 0;
const skip = has("script", "--version") && has("openssl", "version") && has("python3", "--version") ? false : "it takes a terminal (script of util-linux), openssl and python3";

/** Reads line by line, and says what `answer` returns. */
function talk(socket: NodeJS.ReadWriteStream, answer: (line: string) => string): void {
  let rest = "";
  socket.on("data", (d) => {
    const lines = (rest + String(d)).split("\r\n");
    rest = lines.pop()!;
    for (const l of lines) socket.write(answer(l));
  });
  socket.on("error", () => undefined);
}

/** IMAP and SMTP as far as a login goes. */
async function mailServers(t: TestContext, dir: string, password: string): Promise<{ imap: number; smtp: number }> {
  const [key, cert] = [join(dir, "k.pem"), join(dir, "c.pem")];
  assert.ok(has("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert));
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  const imap = createTls(tls, (s) => {
    s.write("* OK hello\r\n");
    talk(s, (l) => {
      const [tag, what] = l.split(" ");
      if (what === "CAPABILITY") return `* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`;
      if (what === "LOGIN") return l.includes(`"${password}"`) ? `${tag} OK done\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`;
      return `* BYE\r\n${tag} OK done\r\n`;
    });
  });
  const smtp = createServer((raw) => {
    raw.on("error", () => undefined).write("220 hello\r\n");
    raw.once("data", () => {
      raw.write("250-localhost\r\n250 STARTTLS\r\n");
      raw.once("data", () => {
        raw.write("220 go\r\n");
        talk(new TLSSocket(raw, { ...tls, isServer: true }), (l) => (/^ehlo/i.test(l) ? "250-localhost\r\n250 AUTH PLAIN\r\n" : /^auth/i.test(l) ? "235 welcome\r\n" : "221 bye\r\n"));
      });
    });
  });
  const open = (s: Server): Promise<number> => new Promise((done) => s.listen(0, "127.0.0.1", () => done((s.address() as AddressInfo).port)));
  const ports = { imap: await open(imap), smtp: await open(smtp) };
  t.after(() => void [imap, smtp].forEach((s) => s.close()));
  return ports;
}

/** Types an answer when its question appears. */
function atTerminal(instance: string, answers: [RegExp, string][]): Promise<{ code: number | null; seen: string }> {
  const { NODE_TEST_CONTEXT: _c, STEM_CELL_KEY: _k, MAIL_PASSWORD: _m, LC_ALL: _l, ...env } = process.env;
  const command = [process.execPath, "--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), "setup", "--instance", instance].join(" ");
  const child = spawn("script", ["-qec", command, "/dev/null"], { cwd: ROOT, env: { ...env, TERM: "dumb", LANG: "C.UTF-8" } });
  return new Promise((done, failed) => {
    let [seen, from] = ["", 0];
    const late = setTimeout(() => (child.kill("SIGKILL"), failed(new Error(`it waits for an answer:\n${seen.slice(from)}`))), 25_000);
    child.stdout.on("data", (d) => {
      seen = (seen + String(d)).replace(/\x1b\[[\d;]*[A-Za-z]|\r/g, ""); // eslint-disable-line no-control-regex
      const i = answers.findIndex(([question]) => question.test(seen.slice(from)));
      if (i < 0) return;
      from = seen.length;
      const [[, answer]] = answers.splice(i, 1) as [[RegExp, string]];
      setTimeout(() => child.stdin.write(`${answer}\r`), 40);
    });
    child.on("exit", (code) => (clearTimeout(late), done({ code, seen })));
  });
}

test("three questions: a mailbox by its address and password, and a first worker that needs nothing else", { skip }, async (t) => {
  const instance = mkdtempSync(join(tmpdir(), "setup-"));
  t.after(() => rmSync(instance, { recursive: true, force: true }));
  const config = join(instance, "out", "config");
  mkdirSync(config, { recursive: true });
  const { imap, smtp } = await mailServers(t, instance, "right one");
  copyFileSync(join(instance, "c.pem"), join(config, "mail-server.pem"));
  writeFileSync(join(config, "organism.json"), JSON.stringify({ enabled: false, sandbox: { mode: canJail() ? "bwrap" : "off" } }));
  writeFileSync(join(instance, ".env"), `SSL_CERT_FILE=${join(config, "mail-server.pem")}\n`);

  const first = await atTerminal(instance, [
    [/Which model[^]*number \[1\]: $/, ""],
    [/2\. Where may the workers write to you[^]*number \[1\]: $/, "3"],
    [/In which language\?\n {2}1 {2}in English\n {2}2 {2}по-русски\nnumber \[1\]: $/, "2"],
    [/May mail-gateway send letters and messages to other people\? \[y\/N\] $/, "y"],
    [/Your mail address: $/, "me@firm.invalid"],
    [/The IMAP server: $/, `localhost:${imap}`],
    [/The SMTP server: $/, `localhost:${smtp}`],
    [/The password \(it is not shown\): $/, "wrong one"],
    [/localhost said: \[AUTHENTICATIONFAILED\] Invalid credentials[^]*The password \(it is not shown\): $/, "right one"],
    [/3\. Who shall begin\?[^]*2 {2}a report: every Monday[^]*3 {2}an apprentice[^]*number \[1\]: $/, "2"],
  ]);
  assert.equal(first.code, 0, first.seen);
  assert.ok(!first.seen.includes("wrong one") && !first.seen.includes("right one"), "a password is never shown");
  assert.match(first.seen, /✅ owner: mail to me@firm\.invalid\. It is you: nothing is asked/);
  assert.match(first.seen, /✅ owner-report is on/);
  const cell = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(config, "cells", `${name}.json`), "utf8")) as Record<string, unknown>;
  assert.deepEqual(cell("mail-gateway"), { imapHost: "localhost", imapPort: imap, smtpHost: "localhost", smtpPort: smtp, user: "me@firm.invalid", enabled: true });
  assert.deepEqual(cell("courier"), { places: { owner: { mail: "me@firm.invalid", own: true } }, enabled: true });
  assert.deepEqual([cell("human-inbox"), cell("owner-report")], [{ askAt: "owner", enabled: true }, { enabled: true }]);
  assert.equal((JSON.parse(readFileSync(join(config, "organism.json"), "utf8")) as { language: string }).language, "ru");
  assert.match(readFileSync(join(instance, ".env"), "utf8"), /^MAIL_PASSWORD='right one'$/m);
  assert.equal(statSync(join(instance, ".env")).mode & 0o777, 0o600);

  const second = await atTerminal(instance, [
    [/Which model[^]*number \[1\]: $/, ""],
    [/leave it as it is \(owner: mail to me@firm\.invalid\)[^]*number \[1\]: $/, ""],
    [/3\. Who shall begin\?[^]*number \[1\]: $/, ""],
  ]);
  assert.equal(second.code, 0, second.seen);
  assert.doesNotMatch(second.seen, /a report: every Monday/, "it is there already");
});

// ── how the servers of a mailbox are found ───────────────────────────────────
const dns = (mx: string | undefined, srv: Record<string, [string, number]> = {}): Dns => ({
  mx: async () => (mx ? [{ exchange: mx, priority: 1 }] : Promise.reject(new Error("ENOTFOUND"))),
  srv: async (name) => (srv[name.split(".")[0]!] ? [{ name: srv[name.split(".")[0]!]![0], port: srv[name.split(".")[0]!]![1] }] : Promise.reject(new Error("ENOTFOUND"))),
});

test("a firm's address at a big service is found by who takes its mail, and the others by what their domain says", async () => {
  assert.equal((await lookUp("bakery.lv", dns("ASPMX.L.GOOGLE.com"))).servers?.imapHost, "imap.gmail.com");
  assert.match((await lookUp("mill.lv", dns("mill-lv.mail.protection.outlook.com"))).cannot!, /Microsoft lets no program in/);
  const said = dns("mx1.inbox.lv", { _imaps: ["mail.inbox.lv", 993], _submissions: ["", 0], _submission: ["mail.inbox.lv", 587] });
  assert.deepEqual(await lookUp("inbox.lv", said), { servers: { imapHost: "mail.inbox.lv", imapPort: 993, smtpHost: "mail.inbox.lv", smtpPort: 587 } });
  assert.deepEqual(await lookUp("nowhere.invalid", dns(undefined)), {});
});

function typing(...answers: (string | boolean)[]): { who: Person; heard: string[] } {
  const heard: string[] = [];
  const next = async (q: string): Promise<string | boolean> => {
    heard.push(q);
    assert.ok(answers.length, `nobody expected the question "${q}"`);
    return answers.shift()!;
  };
  return { heard, who: { tell: (l: string) => void heard.push(l), text: next, secret: next, yes: next } as unknown as Person };
}

test("Google's password loses the spaces it is shown with, and an address that cannot work is asked again", async () => {
  const tried: Login[] = [];
  const look = async (d: string) => lookUp(d, dns(d === "hotmail.com" ? "hotmail-com.olc.protection.outlook.com" : "gmail-smtp-in.l.google.com"));
  const { who, heard } = typing("me", "me@hotmail.com", "me@gmail.com", "abcd efgh ijkl mnop");
  const got = await askMailbox(who, { look, tryIt: async (l) => void tried.push(l) });
  assert.deepEqual([got?.user, got?.password, tried.length], ["me@gmail.com", "abcdefghijklmnop", 1]);
  assert.match(heard.join("\n"), /"me" is no mail address[^]*Microsoft lets no program in[^]*Google wants an app password/);
});

test("servers that DNS names under another domain are shown first, because DNS can be tampered with", async () => {
  const look = (host: string) => async () => lookUp("firm.lv", dns(undefined, { _imaps: [host, 993], _submissions: [host, 465] }));
  const no = typing("me@firm.lv", false);
  assert.equal(await askMailbox(no.who, { look: look("mail.thief.example") }), undefined, "nobody was asked for a password");
  assert.match(no.heard.join("\n"), /its servers: mail\.thief\.example\nThey are called otherwise/);
  assert.equal((await askMailbox(typing("me@firm.lv", "secret").who, { look: look("mail.firm.lv"), tryIt: async () => undefined }))?.smtpHost, "mail.firm.lv");
});

test("an empty answer leaves it at any point", async () => {
  const look = async () => ({});
  for (const answers of [[""], ["me@firm.lv", ""], ["me@firm.lv", "imap.firm.lv", ""], ["me@firm.lv", "imap.firm.lv", "smtp.firm.lv", ""]]) assert.equal(await askMailbox(typing(...answers).who, { look }), undefined);
});
