// files_to — the model RETURNS files, layer 2 writes them.
//
// Why (2026-12-17). Four cells told the model "WRITE these files into …". The model has no write tool, and
// since the same day no tools at all by default — on purpose: a step that reads a stranger's mail must not
// have hands. So the files travel in the ANSWER, as blocks, and the engine writes them after checking the
// one thing that matters: every path stays inside the folder the step declared, and that folder stays
// inside the cell's own output (or, for a cell that declared territory.write, inside the organism's genome/).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFileBlocks, writeAnswerFiles } from "../src/files.js";

const ANSWER = `Here are the files.
=== file: description.md ===
# Ticket 7

The client cannot log in.
=== end ===
=== file: notes/reasoning.md ===
I read the ticket.
=== end ===
{"status":"done"}`;

test("blocks become files, the text around them is left alone", () => {
  const { files, rest } = parseFileBlocks(ANSWER);
  assert.deepEqual(files.map((f) => f.path), ["description.md", "notes/reasoning.md"]);
  assert.equal(files[0]!.content, "# Ticket 7\n\nThe client cannot log in.\n");
  assert.match(rest, /Here are the files\./);
  assert.match(rest, /\{"status":"done"\}/);
});

test("files land under the declared folder, inside the cell's own output", () => {
  const out = mkdtempSync(join(tmpdir(), "sc-files-"));
  const written = writeAnswerFiles(ANSWER, { dir: join(out, "t7"), allowedRoots: [out] });
  assert.deepEqual(written, [join(out, "t7", "description.md"), join(out, "t7", "notes", "reasoning.md")]);
  assert.equal(readFileSync(written[1]!, "utf8"), "I read the ticket.\n");
  rmSync(out, { recursive: true, force: true });
});

test("a path that climbs out, an absolute path, and a folder outside the allowed roots are refused — nothing is written", () => {
  const out = mkdtempSync(join(tmpdir(), "sc-files-"));
  const climb = "=== file: ../../escape.txt ===\nx\n=== end ===";
  assert.throws(() => writeAnswerFiles(climb, { dir: join(out, "a"), allowedRoots: [out] }), /outside/);
  const abs = "=== file: /etc/cron.d/x ===\nx\n=== end ===";
  assert.throws(() => writeAnswerFiles(abs, { dir: join(out, "a"), allowedRoots: [out] }), /outside|absolute/);
  // the folder itself comes from the message ({{input.id}}) — a hostile id must not move it
  assert.throws(() => writeAnswerFiles(ANSWER, { dir: join(out, "..", "elsewhere"), allowedRoots: [out] }), /outside/);
  assert.ok(!existsSync(join(out, "a")), "a refused answer leaves no half-written folder");
  rmSync(out, { recursive: true, force: true });
});

test("no blocks is not an error here — the step's evidence check is what says a file is missing", () => {
  const out = mkdtempSync(join(tmpdir(), "sc-files-"));
  assert.deepEqual(writeAnswerFiles("I could not do it.", { dir: join(out, "a"), allowedRoots: [out] }), []);
  rmSync(out, { recursive: true, force: true });
});

test("an answer cannot fill the disk: too many files or one too large is refused", () => {
  const out = mkdtempSync(join(tmpdir(), "sc-files-"));
  const many = Array.from({ length: 61 }, (_, i) => `=== file: f${i}.md ===\nx\n=== end ===`).join("\n");
  assert.throws(() => writeAnswerFiles(many, { dir: join(out, "a"), allowedRoots: [out] }), /too many/);
  rmSync(out, { recursive: true, force: true });
});

test("in a model step: the answer's files are written under files_to; a hostile id cannot move the folder", async () => {
  const { makeAiExecutor } = await import("../src/executors.js");
  const { parseManifest } = await import("../src/manifest.js");
  const out = mkdtempSync(join(tmpdir(), "sc-files-"));
  const m = parseManifest(`
name = "t"
domain = "d"
workflow = "w"
cell_contract_version = 1
consumes = ["x"]
produces = []
concurrency = 1
queue_limit = 10
max_runs_per_hour = 10
needs = ["delivery", "journal", "clock", "budget", "model"]
effects = []

[[steps]]
name = "draft"
executor = "ai"
prompt = "p"
files_to = "{{paths.cellOut}}/{{input.id}}"

[[steps]]
name = "check"
executor = "code"
module = "steps/check.ts"
`);
  let asked = 0;
  const ai = makeAiExecutor({ model: { name: "fake", call: async () => (asked++, { text: ANSWER, costUsd: 0 }) }, budget: { authorize: () => ({ holdId: "h" }), capture: () => {}, release: () => {} }, capUsd: 1, cellName: "t", cwd: "/c" } as never);
  const ctx = (id: string) => ({ runId: "r", cell: "t", workflow: "w", type: "x", input: { id }, state: {}, config: {}, paths: { cellRoot: "/c", cellOut: out, cellRuns: "/c/runs", instanceRoot: "/i" } });
  const r = await ai(m.steps[0]!, ctx("T-7") as never);
  assert.deepEqual((r.output as { files: string[] }).files, [join(out, "T-7", "description.md"), join(out, "T-7", "notes", "reasoning.md")]);
  assert.equal(r.evidence, undefined, "which files count as evidence is the checking step's call");
  await assert.rejects(() => ai(m.steps[0]!, ctx("../../etc") as never), /outside/);
  await assert.rejects(() => ai(m.steps[0]!, ctx(undefined as never) as never), /a value this run does not carry/);
  assert.equal(asked, 1, "an answer that could be put nowhere is not bought");
  rmSync(out, { recursive: true, force: true });
});
