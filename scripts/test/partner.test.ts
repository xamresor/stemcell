// Two machines of two firms, from real processes (2026-12-23): how they get to know each other, by which way a parcel goes,
// and what a person sees of it. What they trade is in examples/two-firms.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collect } from "@stem-cell/medium";
import { canJail } from "../../cell/src/sandbox.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const STEM_CELL = ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts")];
const SANDBOX = { mode: canJail() ? "bwrap" : "off" };
/** mail-gateway is a Python program, and a worker whose program is missing stays off. */
const noPython = spawnSync("python3", ["--version"]).status !== 0 && "no python3 on this machine";

function machine(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "partner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, value: unknown): void => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
  };
  put("out/config/organism.json", { enabled: false, sandbox: SANDBOX }); // as an install leaves it
  const { NODE_TEST_CONTEXT: _c, STEM_CELL_KEY: _k, MAIL_PASSWORD: _m, ...rest } = process.env;
  const start = (...args: string[]) => spawn("setsid", ["-w", process.execPath, ...STEM_CELL, ...args], { cwd: ROOT, env: { ...rest, STEM_CELL_INSTANCE: dir } });
  const run = async (...args: string[]) => {
    const r = await collect(start(...args), { timeoutMs: 60_000, label: args.join(" ") });
    return { code: r.code, stdout: r.stdout, out: `${r.stdout}${r.stderr}` };
  };
  return {
    dir,
    put,
    run,
    json: (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
    async ok(...args: string[]) {
      const r = await run(...args);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.out}`);
      return r;
    },
    /** its door, and the address of it */
    async door(): Promise<string> {
      const p = start("partner", "door", "--port", "0");
      t.after(() => void p.kill("SIGTERM"));
      let said = "";
      return new Promise((done, failed) => {
        p.stdout.on("data", (d) => {
          said += String(d);
          const port = /127\.0\.0\.1:(\d+)/.exec(said)?.[1];
          if (port) done(`http://127.0.0.1:${port}`);
        });
        p.once("exit", () => failed(new Error(`the door did not open: ${said}`)));
      });
    },
  };
}
const FREELY = ["--ask", "never", "--hold", "0", "--allow", "external.send", "--yes"];

test("over HTTP: the card comes from the door, both have to add each other, and then a trial is signed for", async (t) => {
  const [bakery, mill] = [machine(t), machine(t)];
  const url = await mill.door();
  const [made, own] = await Promise.all([mill.ok("partner", "card", "--name", "Mill Ltd", "--url", url), bakery.ok("partner", "card", "--name", "Bakery Ltd", "--url", "http://127.0.0.1:9")]);
  const letters = /telephone: (\S+)/.exec(made.out)![1]!;
  assert.match(made.stdout, /^[\w-]+\.[\w-]+\.[\w-]+\n$/, "the card alone, so that it can go into a file");

  const nobody = await bakery.run("partner", "add", "mill", url);
  assert.equal(nobody.code, 1);
  assert.match(nobody.out, new RegExp(`Mill Ltd, ${url} \\(this address is in your own network\\)\\nIts key: ${letters}\\nSomebody has to compare the key`));
  assert.ok(!existsSync(join(bakery.dir, "out/config/cells/courier.json")), "and nothing was written");
  const added = await bakery.ok("partner", "add", "mill", url, ...FREELY);
  assert.match(added.out, /✅ mill: Mill Ltd, through their door .*before something goes there: nobody is asked.*whatever comes from them is shown to you first/s);
  assert.deepEqual(bakery.json("out/config/cells/courier.json").places, { mill: { partner: "mill", ask: "never", holdMinutes: 0 } });

  assert.match((await bakery.run("partner", "try", "mill")).out, /nobody was there \(it answered 503\)|goes again by itself/, "nobody works there yet");
  const broken = own.stdout.trim().replace(/.{60}/g, "$&\n");
  await mill.ok("partner", "add", "bakery", broken, "--takes", "order", ...FREELY);
  const again = await bakery.ok("partner", "again", /hello ([0-9a-f]{8}) {2}not signed for yet/.exec((await bakery.ok("partner")).out)![1]!);
  assert.match(again.out, /✅ the machine of mill has signed for it/);
  await mill.ok("pump");
  assert.match((await mill.ok("partner")).out, /bakery: Bakery Ltd.*\n {2}order from them goes to your workers, and everything else is shown to you first\n {2}← \S+ \S+ {2}hello [0-9a-f]{8} {2}a trial/);

  const [there, here] = [mill, bakery].map((m) => m.run("health", "partner-gateway"));
  assert.match((await there!).out, /· partners: bakery\n/);
  assert.match((await here!).out, /· partners: mill; the door for them is not open/);
  await mill.ok("partner", "remove", "bakery");
  const refused = await bakery.run("partner", "try", "mill");
  assert.match(refused.out, /their machine did not take it, and said "this key is not in our book/);
});

test("by mail: the partner's letters are read for their parcels only, and the signature comes with a letter", { skip: noPython }, async (t) => {
  const [bakery, mill] = [machine(t), machine(t)];
  const address = (m: typeof bakery) => (m === mill ? "mill@example.com" : "orders@bakery.example");
  for (const m of [bakery, mill]) {
    m.put(".env", "MAIL_PASSWORD=not-a-real-one\n");
    m.put("out/mail.json", { messages: [] }); // in out/, because the jail shows a worker nothing else of this folder
    m.put("out/config/cells/mail-gateway.json", { enabled: true, fixture: join(m.dir, "out/mail.json"), imapHost: "x", smtpHost: "x", user: address(m), feeds: [{ from: "jobs@example.org", source: "jobs" }] });
  }
  const [a, b] = await Promise.all([bakery.ok("partner", "card", "--name", "Bakery Ltd", "--mail"), mill.ok("partner", "card", "--name", "Mill Ltd", "--mail")]);
  assert.match((await bakery.run("partner", "add", "bakery", a.stdout, ...FREELY)).out, /this is your own card/);
  await Promise.all([bakery.ok("partner", "add", "mill", b.stdout, ...FREELY), mill.ok("partner", "add", "bakery", a.stdout, ...FREELY)]);
  assert.deepEqual(mill.json("out/config/cells/mail-gateway.json").feeds, [{ from: "jobs@example.org", source: "jobs" }, { from: "orders@bakery.example", source: "partner:bakery", only: "application/jose" }]);

  /** what a mail server would do */
  const post = (from: typeof bakery, to: typeof bakery): void => {
    const sent = readFileSync(join(from.dir, "out/cells/mail-gateway/outbox.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    to.put("out/mail.json", { messages: sent.map((s, i) => ({ ...s, message_id: `<${i}@x>`, from: address(from), date: "" })) });
  };
  assert.match((await bakery.ok("partner", "try", "mill")).out, /the letter has left\. Their signature comes with a letter/);
  post(bakery, mill);
  await mill.ok("tick", "task.comms.mail_poll_due", "--period", "none");
  await mill.ok("pump");
  await mill.ok("pump");
  post(mill, bakery);
  await bakery.ok("tick", "task.comms.mail_poll_due", "--period", "none");
  await bakery.ok("pump");
  await bakery.ok("pump");
  assert.match((await bakery.ok("partner")).out, /→ .* hello [0-9a-f]{8} {2}they have signed for it/);

  await mill.ok("partner", "remove", "bakery");
  assert.deepEqual(mill.json("out/config/cells/mail-gateway.json").feeds, [{ from: "jobs@example.org", source: "jobs" }]);
  assert.deepEqual(mill.json("out/config/cells/courier.json").places, {});
});

test("a mistake is said before anything is written", async (t) => {
  const m = machine(t);
  const [empty, noWay, noCard, http, odd] = await Promise.all([
    m.run("partner"),
    m.run("partner", "card", "--name", "Mill Ltd"),
    m.run("partner", "add", "mill", "hello"),
    m.run("partner", "card", "--name", "Mill Ltd", "--url", "http://mill.example"),
    m.run("partner", "takes", "mill", "order"),
  ]);
  assert.match(empty.out, /there is no partner yet/);
  assert.match(noWay.out, /a partner has to know where to send something/);
  assert.match(noCard.out, /this is no parcel of Stem Cell/);
  assert.match(http.out, /everybody on the way could read .* Use https/);
  assert.match(odd.out, /"mill" is no partner of this machine/);
  assert.ok(!existsSync(join(m.dir, "out/config/cells")));
});
