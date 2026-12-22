// jira-spec-drafter: the check that stands behind the model — four documents on disk, or a person.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManifest, type StepContext } from "@stem-cell/cell";
import verify, { REQUIRED_DELIVERABLES } from "../steps/verify.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const KEY = "PROJ-7";
const GOOD = `---\ntask: ${KEY}\n---\n\n${"What the task asks for, in its own words. ".repeat(8)}`;

/** Run the step over a folder with these documents in it. */
async function check(files: Record<string, string>) {
  const cellOut = mkdtempSync(join(tmpdir(), "sc3-spec-"));
  mkdirSync(join(cellOut, KEY));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cellOut, KEY, name), text);
  const result = await verify({ input: { key: KEY }, paths: { cellOut } } as unknown as StepContext);
  rmSync(cellOut, { recursive: true, force: true });
  return result;
}
const all = (text: string) => Object.fromEntries(REQUIRED_DELIVERABLES.map((n) => [n, text]));

test("the prompt asks for exactly the documents the check requires, and Jira is never written to", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, ["corpus.egress"]);
  for (const name of REQUIRED_DELIVERABLES) assert.ok(m.steps[0]!.prompt!.includes(`- ${name}`), name);
});

test("four real documents pass, and each one is named as evidence", async () => {
  const r = await check(all(GOOD));
  assert.equal(r.needsHuman, undefined);
  assert.equal(r.evidence?.length, REQUIRED_DELIVERABLES.length);
});

test("a missing file, a stub, a document about another task and one without frontmatter all go to a person", async () => {
  const { "plan.md": _gone, ...three } = all(GOOD);
  assert.match(String((await check(three)).needsHuman), /plan\.md: was never written/);
  assert.match(String((await check({ ...all(GOOD), "plan.md": `${GOOD} TODO` })).needsHuman), /plan\.md: unfilled stub/);
  assert.match(String((await check({ ...all(GOOD), "plan.md": GOOD.replace(KEY, "PROJ-8") })).needsHuman), /does not mention the task PROJ-7/);
  assert.match(String((await check({ ...all(GOOD), "plan.md": GOOD.slice(4) })).needsHuman), /missing YAML frontmatter/);
});
