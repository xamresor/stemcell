// A function that a model wrote gets its question and nothing else (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JailedFunctions } from "../src/pure.js";
import { canJail } from "../src/sandbox.js";

const skip = canJail() ? false : "bubblewrap does not run here";
const tried = (source: string, questions: unknown[] = [{}], o = {}) => new JailedFunctions(o).answer({ source, questions });
/** the answers without the ways they took */
const ask = async (source: string, questions?: unknown[], o?: object) => (await tried(source, questions, o)).map((a) => ("said" in a ? { said: a.said } : a));
const failed = async (source: string, o = {}): Promise<string> => {
  const [a] = await ask(source, [{}], o);
  assert.ok(a && "failed" in a, JSON.stringify(a));
  return a.failed;
};

test("every question gets its answer, and one that breaks it does not take the others along", { skip }, async () => {
  assert.deepEqual(await ask("export default ({ input }) => ({ fit: input.pay.min > 20 ? 'keep' : 'drop', why: 'оплата ' + input.pay.min });", [{ input: { pay: { min: 30 } } }, { input: {} }, { input: { pay: { min: 5 } } }]), [
    { said: { fit: "keep", why: "оплата 30" } },
    { failed: "Cannot read properties of undefined (reading 'min')" },
    { said: { fit: "drop", why: "оплата 5" } },
  ]);
});

test("it sees no file, no address and no secret of this machine", { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "secret"), "the owner's");
  const heard: string[] = [];
  const server = createServer((req, res) => (heard.push(req.url!), res.end("hello")));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  process.env.PURE_TEST_SECRET = "hunter2";
  t.after(() => void delete process.env.PURE_TEST_SECRET);

  assert.match(await failed(`import { readFileSync } from "node:fs"; export default () => readFileSync(${JSON.stringify(join(dir, "secret"))}, "utf8");`), /it imports node:fs, and it runs alone/);
  assert.match(await failed(`export default async () => (await import("node:fs")).readFileSync(${JSON.stringify(join(dir, "secret"))}, "utf8");`), /callback/);
  assert.match(await failed(`export default async () => (await fetch("http://127.0.0.1:${port}/out")).text();`), /fetch is not defined/);
  assert.deepEqual(heard, []);
  for (const name of ["process", "require", "globalThis.process", "Buffer", "setTimeout", "console"]) assert.match(await failed(`export default () => ${name}.x.y;`), /is not defined|Cannot read properties of undefined/, name);
  assert.match(await failed("export default () => new Function('return 1')();"), /Code generation from strings/);
});

test("the same question gets the same answer tomorrow: there is no clock and no chance", { skip }, async () => {
  assert.match(await failed("export default () => Date.now();"), /asks for the time/);
  assert.match(await failed("export default () => new Date().toISOString();"), /asks for the time/);
  assert.match(await failed("export default () => Date();"), /asks for the time/);
  assert.match(await failed("export default () => new (Object.getPrototypeOf(Date))().getTime();"), /not a constructor/, "the real one is not behind it");
  assert.match(await failed("export default () => new (new Date(0).constructor)().getTime();"), /asks for the time/);
  assert.match(await failed("export default () => new Intl.DateTimeFormat('en').format();"), /asks for the time/);
  assert.match(await failed("export default () => globalThis.Temporal ? String(Temporal.Now.instant()) : Date.now();"), /asks for the time/);
  assert.match(await failed("export default () => Math.random();"), /asks for chance/);
  assert.deepEqual(await ask("export default ({ day }) => new Date(day).toISOString();", [{ day: "2026-12-23" }]), [{ said: "2026-12-23T00:00:00.000Z" }]);
});

test("one that never ends, never stops talking, is no program or gives nothing has failed, and nobody waits for it", { skip }, async () => {
  assert.match(await failed("export default () => { for (;;); };", { maxMs: 500 }), /timed out after 500 ms/);
  assert.match(await failed("export default async () => { for (;;) await null; };", { maxMs: 500 }), /timed out after 500 ms/);
  assert.equal(await failed("export default () => new Promise(() => {});"), "it gave no answer");
  assert.equal(await failed("await new Promise(() => {}); export default () => 1;"), "it ended in the middle");
  assert.match(await failed("export default () => { oops"), /Unexpected end of input/);
  assert.equal(await failed("export const answer = 1;"), "its default export is no function");
  const long = await failed(`const all = 1;\nconst words = /(?:${"word|".repeat(200)}/;\nexport default () => all;`);
  assert.match(long, /^Invalid regular expression: .* … .*Unterminated group$/, "of a long reason both ends are told: the writer has to find the place");
  assert.ok(long.length < 330, `${long.length}`);
  assert.match(await failed(`export default () => 1;\n\nconst words = new RegExp("(" + "word|".repeat(200));`), /Unterminated group \(line 3\)$/, "and the line, where it is known");
  assert.equal(await failed("export default () => {};"), "it gave no answer");
  assert.equal(await failed("export default () => 'x'.repeat(2e6);"), "its answer is too long");
});

/** The parts of the source that a question went through, as text. */
const waysIn = async (source: string, questions: unknown[]): Promise<string[][]> =>
  (await tried(source, questions)).map((a) => {
    assert.ok("said" in a, JSON.stringify(a));
    const { ran } = a;
    return ran.flatMap((from, i) => (i % 2 ? [] : [source.slice(from, ran[i + 1])])).map((s) => s.trim());
  });

test("it says which parts of the code a question went through, and what was asked before does not matter", { skip }, async () => {
  const source = `const LONG = 9, has = (t, w) => t.includes(w);
export default ({ t }) => {
  if (has(t, "yes")) return "keep";
  return t.length > LONG ? "long" : "short";
};`;
  const [yes, short, long] = await waysIn(source, [{ t: "yes" }, { t: "no" }, { t: "no, and at length" }]);
  assert.ok(yes!.join().includes('return "keep"') && !yes!.join().includes('"short"'));
  assert.ok(yes!.join().includes("LONG = 9"), "what stands around the function has a part in every answer");
  assert.ok(short!.join().includes('"short"') && !short!.join().includes('"keep"') && !short!.join().includes('"long"'));
  assert.ok(long!.join().includes('"long"') && !long!.join().includes('"short"'));
  // An engine that speeds a hot function up stops counting it.
  const often = `const has = (t, w) => t.includes(w);\nexport default ({ t, n }) => { let k = 0; for (let i = 0; i < n; i++) if (has(t, "a")) k++; return k; };`;
  const all = await waysIn(often, Array.from({ length: 30 }, () => ({ t: "a", n: 20_000 })));
  assert.deepEqual(new Set(all.map((w) => JSON.stringify(w))).size, 1);
  assert.ok(all[29]!.join().includes("t.includes(w)"));
});

test("the code cannot tell a story about the way it went", { skip }, async () => {
  const [a] = await tried("export default () => 1;\n//# sourceURL=somewhere-else.mjs");
  assert.deepEqual(a, { said: 1, ran: [] }, "it can hide, and then nothing is known, which is no proof");
  // everything that comes back is made of plain text, so a promise or a getter of its own gets nothing of ours into its hands
  const [b] = await ask("export default () => ({ then(yes) { yes(typeof yes.constructor('return globalThis.process')()); } });");
  assert.match(JSON.stringify(b), /Code generation from strings/);
  assert.match(await failed("Promise.prototype.then = function (yes) { globalThis.ours = yes; }; export default () => typeof ours;"), /read only/);
  assert.deepEqual(await ask("JSON.stringify = () => 'forged'; export default async () => ({ a: 1 });"), [{ said: { a: 1 } }]);
});
