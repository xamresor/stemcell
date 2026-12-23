// What two firms rely on: who wrote it, for whom, and that not a letter of it was changed.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_PARCEL, cardFor, fingerprintOf, isKind, isReceiptFor, nameFor, pack, publicKeyOf, readCard, receiptFor, unpack } from "../steps/parcel.js";

const secret = (): string => generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }).d!;
const [bakery, mill, thief] = [secret(), secret(), secret()];
const AT = "2026-12-23T12:00:00.000Z";
const ORDER = { id: nameFor("order 17"), to: publicKeyOf(mill), at: AT, kind: "order", body: { number: "17", lines: [{ item: "flour", quantity: 20 }] } };

test("a parcel says who wrote it, for whom and what, and any program for JWS can check it", () => {
  const text = pack(ORDER, bakery);
  assert.deepEqual(unpack(text), { ...ORDER, from: publicKeyOf(bakery) });
  const [header, , signature] = text.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), { alg: "EdDSA", typ: "stem-cell-parcel" });
  assert.equal(Buffer.from(signature!, "base64url").length, 64);
  assert.equal(pack(ORDER, bakery), text, "made again it is the same");
  assert.match(fingerprintOf(publicKeyOf(bakery)), /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/);
});

test("whoever changes it, or puts another name on it, has no signature", () => {
  const [header, body, signature] = pack(ORDER, bakery).split(".") as [string, string, string];
  const as = (change: object): string => Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), ...change })).toString("base64url");
  const no = /the signature is not of the key/;
  assert.throws(() => unpack(`${header}.${as({ body: { number: "17", lines: [{ item: "flour", quantity: 2000 }] } })}.${signature}`), no);
  assert.throws(() => unpack(`${header}.${as({ to: publicKeyOf(thief) })}.${signature}`), no, "nor can it be meant for somebody else");
  assert.throws(() => unpack(`${header}.${as({ from: publicKeyOf(thief) })}.${signature}`), no);
  assert.throws(() => unpack(`${header}.${as({ from: "A".repeat(43) })}.${signature}`), no);
  const none = Buffer.from('{"alg":"none","typ":"stem-cell-parcel"}').toString("base64url");
  for (const text of [`${none}.${body}.`, `${none}.${body}.${signature}`, `${header}.${body}`, `${header}.${body}.${signature}.x`, `${header}.${body}.${signature}=`, "", "hello", "x".repeat(MAX_PARCEL + 1)]) {
    assert.throws(() => unpack(text), /this is no parcel of Stem Cell/);
  }
  assert.throws(() => unpack(`${header}.${as({ v: 2 })}.${signature}`), /a newer kind of parcel/);
  assert.throws(() => unpack(`${header}.${as({ id: "../../etc/passwd" })}.${signature}`), /something is missing/);
  assert.throws(() => unpack(`${header}.${Buffer.from("null").toString("base64url")}.${signature}`), /something is missing/);
});

test("the receipt is for these very words", () => {
  const text = pack(ORDER, bakery);
  const receipt = unpack(receiptFor(text, AT, mill));
  assert.deepEqual([receipt.from, receipt.to, receipt.answers], [publicKeyOf(mill), publicKeyOf(bakery), ORDER.id]);
  assert.equal(isReceiptFor(receipt, text), true);
  assert.equal(isReceiptFor(receipt, pack({ ...ORDER, body: { number: "18" } }, bakery)), false);
  assert.equal(isReceiptFor(unpack(text), text), false);
});

test("a card is signed by whoever it is about, and holds nothing that draws on a screen", () => {
  const card = cardFor({ name: "Bakery Bērziņš & Co.", mail: "orders@bakery.lv", url: "https://bakery.lv/partner/" }, AT, bakery);
  assert.deepEqual(readCard(card), { key: publicKeyOf(bakery), name: "Bakery Bērziņš & Co.", mail: "orders@bakery.lv", url: "https://bakery.lv/partner" });
  const told = (body: object): string => pack({ id: nameFor("c"), to: "*", at: AT, kind: "card", body: body as Record<string, unknown> }, thief);
  assert.throws(() => readCard(told({ name: "Mill\u001b[2J", mail: "a@b.lv" })), /no name that can be shown/);
  assert.throws(() => readCard(told({ name: "Mill\u202E", mail: "a@b.lv" })), /no name that can be shown/);
  assert.throws(() => readCard(told({ name: "Mill", mail: "a@b.lv, c@d.lv" })), /the mail address on this card is none/);
  assert.throws(() => readCard(told({ name: "Mill", url: "file:///etc/passwd" })), /the web address on this card is none/);
  assert.throws(() => readCard(told({ name: "Mill" })), /neither a mail address nor a web address/);
  assert.throws(() => readCard(pack(ORDER, bakery)), /this is no card, it is a parcel with the kind "order"/);
});

test("a kind is one word, and none that the message has a field for already", () => {
  assert.deepEqual(["order", "price_list", "partner", "id", "Order", "", "../x", 7].map(isKind), [true, true, false, false, false, false, false, false]);
  assert.throws(() => pack({ ...ORDER, kind: "partner" }, bakery), /no name for a kind/);
  assert.throws(() => pack({ ...ORDER, body: { text: "x".repeat(MAX_PARCEL) } }, bakery), /too large for a parcel/);
});

test("the page for whoever writes the other side has an example that this code takes", () => {
  const page = readFileSync(join(import.meta.dirname, "..", "..", "..", "docs", "PARTNERS.md"), "utf8");
  const [order, receipt] = [...page.matchAll(/```\n(eyJ[\w.\n-]+)```/g)].map((m) => m[1]!.replace(/\n/g, "")) as [string, string];
  const said = unpack(order);
  assert.deepEqual([said.kind, said.body], ["order", { number: "B-17", item: "rye flour", kg: 500 }]);
  assert.ok(page.includes(said.from) && page.includes(said.to) && page.includes(fingerprintOf(said.from)));
  assert.equal(isReceiptFor(unpack(receipt), order), true);
  assert.equal(unpack(receipt).from, said.to);
});
