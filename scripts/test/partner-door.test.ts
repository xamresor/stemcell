// The partners' door (2026-12-23). The internet can reach it, so what it says no to matters more than what it takes.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryDelivery, fixedClock } from "@stem-cell/medium";
import { payloadOf, trustOf, type Envelope } from "../../cell/src/envelope.js";
import { StaticRegistry } from "../../cell/src/registry.js";
import { carry } from "../../genome/partner-gateway/steps/carry.js";
import { cardFor, nameFor, pack, publicKeyOf, readCard, receiptFor, unpack, type Parcel } from "../../genome/partner-gateway/steps/parcel.js";
import { Shelf } from "../../genome/partner-gateway/steps/shelf.js";
import { servePartnerDoor, type Settings } from "../cli/partner-door.js";

const secret = (): string => generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!;
const [MILL, BAKERY, THIEF] = [secret(), secret(), secret()];
const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const at = new Date(NOW).toISOString();
const parcel = (over: Partial<Omit<Parcel, "from">> = {}, by = BAKERY): string => pack({ id: nameFor("17"), to: publicKeyOf(MILL), at, kind: "order", body: { number: "17" }, ...over }, by);

/** The same parcel with one bit of its signature turned. */
function changed(text: string): string {
  const [head, body, signature] = text.split(".") as [string, string, string];
  const bytes = Buffer.from(signature, "base64url");
  bytes[0]! ^= 1;
  return [head, body, bytes.toString("base64url")].join(".");
}

async function mill(t: TestContext) {
  const cellOut = mkdtempSync(join(tmpdir(), "door-"));
  const clock = fixedClock(NOW);
  const delivery = new MemoryDelivery({ clock });
  const registry = new StaticRegistry([{ name: "partner-gateway", domain: "comms", workflow: "partner-bridge", consumes: ["task.partner.parcel_came"], produces: [], cell_contract_version: 1 }]);
  const here: { settings: Settings; on: boolean } = { on: true, settings: { me: { name: "Mill Ltd", mail: "mill@example.com", url: "https://mill.example/partner" }, partners: { bakery: { key: publicKeyOf(BAKERY), mail: "b@example.com" } } } };
  const door = await servePartnerDoor({ secret: MILL, settings: () => here.settings, works: () => here.on, cellOut, delivery, registry, clock, version: "1.2.3", port: 0 });
  t.after(async () => {
    await door.close();
    rmSync(cellOut, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${door.port}`;
  const post = async (body: string, path = "/message:send") => {
    const r = await fetch(url + path, { method: "POST", body });
    return { code: r.status, said: (await r.json()) as { error?: { status: string; message: string }; message?: unknown } };
  };
  return { url, post, here, delivery, clock, shelf: new Shelf(cellOut), brings: (text: string) => carry(`${url}/partner`, "x", text) };
}

test("a parcel of a partner goes on the queue with the partner's name, and is signed for", async (t) => {
  const m = await mill(t);
  const text = parcel();
  const said = await m.brings(text);
  assert.ok("receipt" in said, JSON.stringify(said));
  assert.deepEqual([unpack(said.receipt).from, unpack(said.receipt).answers], [publicKeyOf(MILL), nameFor("17")]);
  const env = JSON.parse(m.delivery.claimNext("partner-gateway")!.body) as Envelope;
  assert.deepEqual(payloadOf(env), { parcel: text, receipt: said.receipt });
  assert.deepEqual(trustOf(env), { level: "low", reasons: ["partner:bakery"] });
  assert.ok("receipt" in (await m.brings(text)));
  assert.equal(m.delivery.claimNext("partner-gateway"), undefined, "brought again, it is signed for again and counts once");
});

test("what is on the shelf already gets the signature it had, however much later it comes", async (t) => {
  const m = await mill(t);
  const text = parcel();
  const receipt = receiptFor(text, at, MILL);
  m.shelf.put(nameFor("17"), { way: "in", partner: "bakery", kind: "order", at, parcel: text, receipt, state: "given", by: "x" });
  m.clock.advance(400 * 86_400_000);
  assert.deepEqual(await m.brings(text), { receipt });
  assert.equal(m.delivery.depth("partner-gateway"), 0);
  assert.deepEqual(await m.brings(parcel({ body: { number: "18" } })), { refused: "another parcel with this name came before, and that one counts" });
});

test("a stranger, a parcel for somebody else and a changed one get a no, and nothing is written", async (t) => {
  const m = await mill(t);
  const no = async (text: string): Promise<string> => {
    const said = await m.brings(text);
    return "refused" in said ? said.refused : JSON.stringify(said);
  };
  assert.match(await no(parcel({}, THIEF)), /^this key is not in our book\. Send your card/);
  assert.match(await no(parcel({ to: publicKeyOf(THIEF) })), /meant for another machine/);
  assert.match(await no(changed(parcel())), /the signature is not of the key/);
  assert.match(await no(parcel().slice(0, -2)), /no parcel|the signature is not of the key/);
  assert.match(await no(cardFor({ name: "Bakery", mail: "b@example.com" }, at, BAKERY)), /a card is not taken at the door/);
  assert.match(await no(receiptFor(pack({ id: nameFor("y"), to: publicKeyOf(BAKERY), at, kind: "order", body: {} }, MILL), at, BAKERY)), /a receipt is not taken/);
  assert.equal(m.delivery.depth("partner-gateway"), 0);
  m.here.settings = { ...m.here.settings, partners: {} };
  assert.match(await no(parcel()), /not in our book/, "a partner who was removed is a stranger at once");
});

test("nobody at work, too much waiting, too many in a minute: come again later", async (t) => {
  const m = await mill(t);
  const later = async (n: number): Promise<string> => {
    const said = await m.brings(parcel({ id: nameFor(String(n)) }));
    return "later" in said ? said.later : "taken";
  };
  for (let i = 0; i < 60; i++) assert.equal(await later(i), "taken");
  assert.equal(await later(60), "it answered 429");
  m.clock.advance(61_000);
  assert.equal(await later(61), "taken");
  for (let i = 0; i < 200; i++) m.delivery.enqueue("partner-gateway", { idemKey: `k${i}`, type: "t", body: "{}" });
  m.clock.advance(61_000);
  assert.equal(await later(62), "it answered 503");
  const rested = await mill(t);
  rested.here.on = false;
  assert.deepEqual(await rested.brings(parcel()), { later: "it answered 503" });
  assert.equal((await fetch(`${rested.url}/card`)).status, 200, "somebody has to be the first to add the other");
});

test("whatever else comes gets an answer in the form of A2A, and a mistake inside is not told to a stranger", async (t) => {
  const m = await mill(t);
  for (const body of ["", "hello", "null", "[]", "{}", '{"message":{"parts":"x"}}', '{"message":{"parts":[null,{"text":"hi"}]}}']) {
    const { code, said } = await m.post(body);
    assert.deepEqual([code, said.error!.status], [400, "INVALID_ARGUMENT"], body);
  }
  assert.equal((await m.post("x".repeat(70_000))).code, 413);
  assert.equal((await m.post("{}", "/tasks/1:cancel")).code, 404);
  t.mock.method(console, "error", () => undefined);
  m.here.settings = { partners: { bakery: { key: "wrong" } } };
  const { code, said } = await m.post(JSON.stringify({ message: { parts: [{ text: parcel(), mediaType: "application/jose" }] } }));
  assert.deepEqual([code, said.error!.message], [500, "something is wrong here. Please come again later"]);
});

test("everybody may have the card, and a program of A2A learns what this is", async (t) => {
  const m = await mill(t);
  const card = await (await fetch(`${m.url}/partner/card`)).text();
  assert.deepEqual(readCard(card), { key: publicKeyOf(MILL), name: "Mill Ltd", mail: "mill@example.com", url: "https://mill.example/partner" });
  const a2a = (await (await fetch(`${m.url}/.well-known/agent-card.json`)).json()) as { supportedInterfaces: object[]; capabilities: { extensions: { required: boolean; params: object }[] } };
  assert.deepEqual(a2a.supportedInterfaces, [{ url: "https://mill.example/partner", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }]);
  assert.deepEqual([a2a.capabilities.extensions[0]!.required, a2a.capabilities.extensions[0]!.params], [true, { key: publicKeyOf(MILL) }]);
  assert.match(await (await fetch(`${m.url}/`)).text(), /nothing to look at/);
  m.here.settings = { partners: {} };
  assert.deepEqual([(await fetch(`${m.url}/card`)).status, (await fetch(`${m.url}/.well-known/agent-card.json`)).headers.get("content-type")], [404, "text/plain; charset=utf-8"], "no card was made yet");
});
