// Code that one machine gives to another (2026-12-23): the file, its signature, and what a reader has to be able to see.
import test from "node:test";
import assert from "node:assert/strict";
import { fingerprintOf, newSecret, publicKeyOf, signText, signedBy } from "../src/identity.js";
import { hiddenIn, readSkill, writeSkill, type Skill } from "../src/skill.js";

const secret = newSecret();
const CODE = `// words of an order, without their marks
const ORDER = /pasut|order|заказ/;
const plain = (t) => t.toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g, "");
export default ({ input }) => ({ fit: ORDER.test(plain(input.text)) ? "keep" : "drop" });
`;
const ABOUT: Omit<Skill, "key"> = { worker: "lead-triage", step: "judge", question: "0a1b", exam: { agreed: 47, differed: 0, unsure: 3, failed: 0 }, from: 50, by: "claude-sonnet-5-6", at: "2026-12-23T10:00:00.000Z", code: CODE };

test("a machine has one key: a line in its .env, and four short groups to read out on the phone", () => {
  assert.match(secret, /^[\w-]{43}$/);
  assert.notEqual(newSecret(), secret);
  const key = publicKeyOf(secret);
  assert.match(key, /^[\w-]{43}$/);
  assert.match(fingerprintOf(key), /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/);
  const seal = signText(secret, "ten chairs");
  assert.ok(signedBy(key, "ten chairs", seal));
  assert.ok(!signedBy(key, "ten chair", seal));
  assert.ok(!signedBy(publicKeyOf(newSecret()), "ten chairs", seal));
  assert.ok(!signedBy("no key", "ten chairs", seal), "a broken key is no reason to fall over");
  assert.throws(() => publicKeyOf("short"), /is not a key of this kind/);
});

test("a skill is the code itself, and its first lines say who has signed it", () => {
  const file = writeSkill(ABOUT, secret);
  assert.match(file, /^\/\/ Stem Cell skill 1/);
  assert.ok(file.endsWith(CODE), "whoever opens it reads the code as it is");
  assert.deepEqual(readSkill(file), { ...ABOUT, key: publicKeyOf(secret) });
  assert.deepEqual(readSkill(file.replaceAll("\n", "\r\n")), { ...ABOUT, key: publicKeyOf(secret) }, "a mail program changes the ends of lines");
});

test("a changed letter, number or name is no signature any more", () => {
  const file = writeSkill(ABOUT, secret);
  for (const [from, to] of [["pasut", "zebra"], ['"agreed":47', '"agreed":50'], ["lead-triage", "mail-triage"], [publicKeyOf(secret), publicKeyOf(newSecret())]] as const) {
    assert.ok(file.includes(from));
    assert.throws(() => readSkill(file.replace(from, to)), /has been changed since it was signed/);
  }
  assert.throws(() => readSkill(CODE), /this is no skill/);
  assert.throws(() => readSkill(file.replace(/^\/\/ signature: .*$/m, "")), /its signature is missing/);
  assert.throws(() => readSkill(file.replace("skill 1", "skill 2")), /a newer kind of skill/);
});

test("what its giver writes about himself cannot draw on the reader's screen", () => {
  assert.throws(() => writeSkill({ ...ABOUT, by: "\u001b[2J trusted" }, secret), /by: .* may stand there/);
  assert.throws(() => writeSkill({ ...ABOUT, worker: "../nurse" }, secret), /worker: /);
});

test("a word that a reader cannot see has no place in it", () => {
  assert.equal(hiddenIn(CODE), undefined, "taking the marks off letters is the usual thing");
  assert.equal(hiddenIn('\tconst loud = /⚠️|❗/;'), undefined);
  for (const [source, what] of [
    ['const a = "\\x7a\\x65bra";', /line 1 writes letters as numbers/],
    ['const a = "ok";\nconst b = "\\u007aebra";', /line 2 writes letters as numbers/],
    ["const a = String.fromCharCode(122);", /writes letters as numbers/],
    ["const sum = [...t].reduce((n, c) => n + c.codePointAt(0), 0);", /writes letters as numbers/],
    ["const a = atob('emVicmE=');", /writes letters as numbers/],
    [`const a = 1;${" ".repeat(200)}const b = "zebra";`, /has code far out to the right/],
    ["const a = \"ze\u200bbra\";", /has a character that nobody sees/],
    ["const a = \"\u202egnp\";", /has a character that nobody sees/],
  ] as const) assert.match(hiddenIn(source) ?? "", what, source);
});
