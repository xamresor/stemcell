// Real child processes on purpose: both faults this guards against live in the pipes, where a fake has none.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { collect } from "../src/process.js";

const node = (code: string) => spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "pipe"] });

test("a letter cut in half between two chunks arrives whole, in the answer and in the error text", async () => {
  for (const stream of ["stdout", "stderr"] as const) {
    const code = `const b = Buffer.from("šķūnis, привет");
      process.${stream}.write(b.subarray(0, 1));
      setTimeout(() => process.${stream}.write(b.subarray(1)), 60);`;
    assert.equal((await collect(node(code), { timeoutMs: 10_000, label: "t" }))[stream], "šķūnis, привет");
  }
});

test("a program that dies without reading a large input is a result, not a crash of this process", async () => {
  const r = await collect(node(`console.error("no such module"); process.exit(3)`), { timeoutMs: 10_000, label: "t", input: "x".repeat(5_000_000) });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /no such module/);
});

test("a program that hangs is killed, and the error names it", async () => {
  await assert.rejects(() => collect(node("setInterval(() => {}, 1000)"), { timeoutMs: 100, label: "the slow one" }), /the slow one timed out after 100 ms/);
});

test("a program that is not there is an error that names it", async () => {
  await assert.rejects(() => collect(spawn("/no/such/program"), { timeoutMs: 1000, label: "ghost" }), /ghost could not be started/);
});
