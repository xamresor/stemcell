// `stem-cell habits`: what the apprentice has seen, and the owner's word given at the keyboard (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collect } from "@stem-cell/medium";

const ROOT = resolve(import.meta.dirname, "..", "..");
const DAY = 24 * 3_600_000;

test("the list says what it could do, a yes answers the question that waits, and a no stays a no", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "habits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ enabled: false }));
  for (const name of ["apprentice", "human-inbox"]) writeFileSync(join(dir, "out", "config", "cells", `${name}.json`), JSON.stringify({ enabled: true }));
  const { NODE_TEST_CONTEXT: _c, ...env } = process.env;
  const cli = async (...args: string[]): Promise<string> => {
    const r = await collect(spawn(process.execPath, ["--import", "tsx", "scripts/stem-cell.ts", ...args], { cwd: ROOT, env: { ...env, STEM_CELL_INSTANCE: dir } }), { label: args.join(" "), timeoutMs: 60_000 });
    return `${r.stdout}${r.stderr}`;
  };
  assert.match(await cli("habits"), /^nobody has shown it anything yet/);

  const from = (who: string, place: string, n: number) => Array.from({ length: n + 1 }, (_, i) => ({ id: `${who}${i}`, at: new Date(Date.now() - (n - i) * DAY).toISOString(), kinds: [who], title: `letter ${i}`, place: i === n ? "inbox" : place }));
  await cli("run", "apprentice", "--json", JSON.stringify({ source: "mail", items: [...from("news@shop.example", "trash", 40), ...from("bills@shop.example", "folder:Bills", 30)] }));
  await cli("pump", "human-inbox");
  const list = await cli("habits");
  assert.match(list, /72 seen, and with 70 of them it is plain what you did\. 60 it could have put away for you, 60 of these the way you did\./);
  assert.match(list, / 1 {2}news@shop\.example → trash +asks you · foretold 35 of 35 right\n +2 {2}bills@shop\.example → "Bills" +asks you/);
  assert.match(list, /mail-habits is off, so nothing new is seen/);

  assert.match(await cli("habits", "on", "1"), / 1 {2}news@shop\.example → trash +does it since \d{4}-\d\d-\d\d · 0 put away/);
  const decisions = JSON.parse(readFileSync(join(dir, "out", "cells", "human-inbox", "decisions.json"), "utf8")) as { id: string; state: string; chose?: string }[];
  assert.deepEqual(decisions.map((d) => [d.id, d.state, d.chose]), [["habit:mail:1:news@shop.example", "decided", "on"], ["habit:mail:1:bills@shop.example", "open", undefined]], "the question does not go on waiting");
  assert.match(await cli("habits", "never", "news@shop.example"), /news@shop\.example → trash +never, as you said/, "and what is allowed can be taken back");
  assert.match(await cli("habits", "on", "nobody@x"), /it knows no habit "nobody@x"/);
  assert.match(await cli("habits", "perhaps", "1"), /stem-cell habits on\|watch\|never <kind>/);
});
