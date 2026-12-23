// Passwords and keys do not belong in the journal (2026-12-23, the idea is AgentRun's redaction).
//
// An error text is written by whatever failed, and some quote the request: the address with the password in it, the
// header with the key. The journal keeps it, a page shows it, and a person pastes it into a chat.
//
// The samples are put together from pieces, so that no scanner takes this file for a leak.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hideSecrets } from "../src/secrets.js";
import { code, model, organism, thinker } from "./fixture.js";

const abc = (n: number): string => "aB3dE6gH9k".repeat(Math.ceil(n / 10)).slice(0, n);

test("known shapes are hidden, and the words around them stay", () => {
  const secret = [
    `sk-ant-api03-${abc(40)}`,
    `sk-proj-${abc(40)}`,
    `ghp_${abc(36)}`,
    `github_pat_${abc(40)}`,
    `xoxb-${abc(24)}`,
    `12345678901:${abc(35)}`,
    `AKIA${"ABCD2345".repeat(2)}`,
    `AIza${abc(35)}`,
    `eyJ${abc(20)}.eyJ${abc(20)}.${abc(30)}`,
    `sk_live_${abc(24)}`,
    `glpat-${abc(20)}`,
    `hf_${abc(34)}`,
    `-----BEGIN PRIVATE KEY-----\n${abc(64)}\n-----END PRIVATE KEY-----`,
    `-----BEGIN OPENSSH PRIVATE KEY-----\n${abc(64)}`,
  ];
  for (const s of secret) assert.equal(hideSecrets(`refused: ${s} is not valid`, {}).replace(/ is not valid$/, ""), "refused: [hidden]", s.slice(0, 12));
});

test("what a label gives away is hidden, and the label stays", () => {
  const same: [string, string][] = [
    [`GET https://user:${abc(12)}@example.org/x failed`, "GET https://user:[hidden]@example.org/x failed"],
    [`authorization: Basic ${abc(24)}==`, "authorization: Basic [hidden]"],
    [`Authorization: Bearer ${abc(24)}`, "Authorization: Bearer [hidden]"],
    [`login with password=${abc(9)} refused`, "login with password=[hidden] refused"],
    [`{"api_key": "${abc(20)}", "n": 1}`, `{"api_key": "[hidden]", "n": 1}`],
    [`https://example.org/hook?sig=${abc(20)}&page=2`, "https://example.org/hook?sig=[hidden]&page=2"],
  ];
  for (const [before, after] of same) assert.equal(hideSecrets(before, {}), after);
});

test("a value this process was given as a secret is hidden wherever it stands", () => {
  const env = { MAIL_PASSWORD: "correct horse battery", PATH: "/usr/bin:/bin", MAX_TOKENS: "4000", SHOP_TOKEN: "short" };
  assert.equal(hideSecrets("535 for correct horse battery in /usr/bin:/bin, 4000 short", env), "535 for [hidden] in /usr/bin:/bin, 4000 short");
});

test("an ordinary message is left alone", () => {
  for (const s of [
    "Unexpected token } in JSON at position 12",
    'step "judge" claimed evidence that does not exist: /srv/out/cells/x/report.md',
    "worker \"python3 steps/send.py\" gave no answer within 300000 ms",
    "budget refused $0.50 for lead-triage:judge:listings:2026-12-23: the total budget is $5.00",
    "mail:<CAF3x9_abcdefghijklmnopqrstuvwxyz0123456789@mail.example.org> has no sender",
    "commit 59fa270c2d5b1f0e8a7c6d5e4f3a2b1c0d9e8f7a is not on main",
    "https://example.org/jobs?page=2&sort=date",
    "a basic responsibilities section is missing",
  ]) assert.equal(hideSecrets(s, {}), s);
});

test("in a whole run: not in the journal, the trouble code, the receipt or the record, and the work itself is untouched", async () => {
  const o = organism();
  const key = `sk-ant-api03-${abc(40)}`;
  o.write("thinker", thinker(code("fetch") + code("send")));
  const seen: unknown[] = [];
  const steps: Record<string, (ctx: { state: unknown }) => unknown> = {
    fetch: () => ({ output: { key } }),
    send: (ctx) => { seen.push(ctx.state); throw new Error(`401 for ${key}`); },
  };
  const cell = await o.open("thinker", { model: model(() => ({ text: "", costUsd: 0 })) }, { loadModule: async (path) => (async (ctx: never) => steps[/([\w-]+)\.mjs$/.exec(path)![1]!]!(ctx)) as never });
  o.ask(cell, "a");
  const [r] = await cell.pump();
  assert.equal(r!.status, "failed");
  assert.equal(r!.error, "401 for [hidden]");
  assert.deepEqual(seen, [{ fetch: { key } }], "a step still gets what the step before it gave");
  const written = JSON.stringify(o.medium.journal.read()) + readFileSync(r!.recordPath!, "utf8");
  assert.ok(written.includes("401 for [hidden]"));
  assert.ok(!written.includes(key));
  o.cleanup();
});
