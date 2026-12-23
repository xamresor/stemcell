// One compiler run for every worker of this machine: each hears about its own mistakes and nobody else's.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOwn } from "../check-own.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function worker(genome: string, name: string, step: string): void {
  const dir = join(genome, name);
  for (const d of ["steps", "test"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "cell.toml"), `name = "${name}"\ndomain = "demo"\nworkflow = "w"\ncell_contract_version = 1\nconsumes = []\nproduces = []\nconcurrency = 1\nqueue_limit = 5\nneeds = []\neffects = []\n[[steps]]\nname = "do"\nexecutor = "code"\nmodule = "steps/do.ts"\n`);
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "steps", "do.ts"), step);
  writeFileSync(join(dir, "test", "a.test.mjs"), 'import test from "node:test";\ntest("ok", () => {});\n');
}

test("a type mistake is reported under its own worker, also when the genome folder is a link", (t) => {
  const base = mkdtempSync(join(tmpdir(), "sc-own-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const elsewhere = join(base, "repository");
  worker(elsewhere, "clean", "export default async () => ({ output: {} });\n");
  worker(elsewhere, "wrong", 'export const n: number = "x";\nexport default async () => ({ output: {} });\n');
  worker(elsewhere, "trusting", "export default async () => ({ output: {} });\n");
  writeFileSync(join(elsewhere, "trusting", "steps", "mail.py"), "box = imaplib.IMAP4_SSL(host)\n");
  mkdirSync(join(base, "machine"));
  symlinkSync(elsewhere, join(base, "machine", "genome"));

  const said: string[] = [];
  t.mock.method(console, "log", (line: string) => void said.push(line));
  assert.equal(checkOwn(ROOT, join(base, "machine"), []), 1);
  const text = said.join("\n");
  assert.match(text, /✅ clean\n❌ trusting\n {4}✗ steps\/mail\.py:1: this connection checks no certificate.*\n❌ wrong\n {4}✗ types:\n.*wrong\/steps\/do\.ts.*TS2322/);
  assert.equal(text.match(/TS2322/g)!.length, 1);
});
