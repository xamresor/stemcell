// The forge. Its own suite has one job above the others: prove that it cannot reintroduce, one cartridge
// at a time, exactly what the re-cut removed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManifest } from "@stem-cell/cell";
import { asList, surveyCatalog } from "../steps/survey.js";
import { draftEnv, inspectDraft, REQUIRED_FILES } from "../steps/verify.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));

const cell = (name: string, consumes: string[], produces: string[]) =>
  ({ name, domain: "d", workflow: "w", consumes, produces, cell_contract_version: 1, concurrency: 1, needs: [], effects: [], codes: [], steps: [] }) as never;

test("the manifest is what it claims: three steps, the generative one in the middle, quotas present", () => {
  assert.equal(manifest.steps.map((s) => `${s.name}:${s.executor}`).join(" → "), "survey:code → draft:ai → verify:code");
  assert.deepEqual(manifest.effects, ["territory.write", "corpus.egress"], "it writes cells into the source tree, and the model that drafts them reads it");
  assert.ok(manifest.queue_limit && manifest.max_runs_per_hour, "invariant 9");
  assert.equal(manifest.budget!.max_usd_per_run, 3.5);
  // shipped OFF: a forge that runs unasked on somebody else's machine is what R7 exists to prevent
  assert.equal((JSON.parse(readFileSync(join(CELL_ROOT, "config.json"), "utf8")) as { enabled: boolean }).enabled, false);
});

test("R7 is a declaration here, not a promise — the forge sees shape and never content", () => {
  const draft = manifest.steps[1]!;
  assert.equal(draft.shape_only, true, "a forge that reads rows is the thing R7 exists to prevent");
  // and it is layer 2 that does it: the step cannot opt out by being careless, only the manifest can, and
  // the run records how many values were kept out of the prompt
  assert.equal(draft.executor, "ai", "the filter sits at the prompt, so it only means anything on a model step");
});

test("the prompt teaches the NEW shape, and says the two words that stop the old one", () => {
  const p = manifest.steps[1]!.prompt!;
  for (const must of ["NO CODE OUTSIDE steps/", "spool-janitor", 'executor = "observe"', 'executor = "maintain"', "[serve]", "needsHuman", "emit: []"])
    assert.ok(p.includes(must), `the draft prompt must teach: ${must}`);
  // and it must not teach the things that made fourteen cells carry plumbing
  for (const never of ["run.ts", "cell.ts"]) {
    const taught = new RegExp(`write[^.]*${never.replace(".", "\\.")}`, "i").test(p);
    assert.ok(!taught, `the prompt must not ask for ${never}`);
  }
  assert.ok(p.includes("Never a port"), "a forged cell that picks a port would bring the whole class of bug back");
});

test("survey refuses to build what the catalogue already covers", () => {
  const catalog = [cell("task-intake", ["task.comms.telegram_message"], ["task.uat.spec_requested"]), cell("drafter", ["task.uat.spec_requested"], ["task.uat.spec_drafted"])];
  const dup = surveyCatalog(catalog, { name: "new-thing", consumes: ["task.comms.telegram_message"], produces: ["task.uat.spec_requested"] });
  assert.deepEqual(dup.covering, ["task-intake"], "two half-maintained cells on one contact rule is the expensive mistake");

  const fresh = surveyCatalog(catalog, { name: "new-thing", consumes: ["task.uat.spec_drafted"], produces: ["task.ops.filed"] });
  assert.deepEqual(fresh.covering, []);
  assert.deepEqual(fresh.neighbours.map((n) => n.name), ["drafter"], "it names who the new cell will compose with");
  assert.equal(surveyCatalog(catalog, { name: "drafter", consumes: [], produces: [] }).nameTaken, true);
});

test("asList: a flag string and a real array mean the same thing", () => {
  assert.deepEqual(asList("a, b"), ["a", "b"]);
  assert.deepEqual(asList(["a", "b"]), ["a", "b"]);
  assert.deepEqual(asList(undefined), []);
});

test("THE re-teaching, checked: a draft carrying code outside steps/ is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "forged-"));
  mkdirSync(join(dir, "steps"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  // a draft that satisfies the package contract: files present, and a package.json that asks to be
  // typechecked and tested. Since 2026-08-20 a cartridge without those scripts is refused by the forge.
  for (const f of REQUIRED_FILES) writeFileSync(join(dir, f), f === "package.json" ? JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "tsx --test test/*.ts" } }) : "{}");
  writeFileSync(join(dir, "steps", "do.ts"), "export default async () => ({ output: {} });");
  writeFileSync(join(dir, "test", "a.test.ts"), "");
  assert.deepEqual(inspectDraft(dir).problems, [], "a manifest, a config, a package, a genome and tests IS a cell");

  // the v2 shape: the two files that made fourteen cells carry plumbing
  writeFileSync(join(dir, "cell.ts"), "export default defineCell({});");

  const withPlumbing = inspectDraft(dir).problems;
  assert.equal(withPlumbing.length, 1);
  assert.match(withPlumbing[0]!, /cell\.ts: a cell contains no code outside steps\//);

  rmSync(dir, { recursive: true, force: true });
});

test("a draft with no tests is not a cell, and neither is one missing its manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "forged-"));
  mkdirSync(join(dir, "steps"), { recursive: true });
  // a draft that satisfies the package contract: files present, and a package.json that asks to be
  // typechecked and tested. Since 2026-08-20 a cartridge without those scripts is refused by the forge.
  for (const f of REQUIRED_FILES) writeFileSync(join(dir, f), f === "package.json" ? JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "tsx --test test/*.ts" } }) : "{}");
  assert.match(inspectDraft(dir).problems.join(" "), /no tests/, "a cell is born with them");

  const bare = mkdtempSync(join(tmpdir(), "forged-"));
  assert.match(inspectDraft(bare).problems.join(" "), /missing cell\.toml/);
  // and the v2 list is NOT the v3 list: nothing here demands run.ts or cell.ts
  assert.deepEqual(REQUIRED_FILES, ["cell.toml", "config.json", "package.json", "tsconfig.json"]);

  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

test("the forge asks for nothing its own prompt forgot to name", () => {
  // The prompt listed neither tsconfig.json nor the typecheck script, so a draft that followed it to the
  // letter was always refused.
  const p = manifest.steps[1]!.prompt!;
  for (const f of REQUIRED_FILES) assert.match(p, new RegExp(`^  ${f.replace(".", "\\.")} `, "m"), `the prompt must ask for ${f}`);
  assert.match(p, /"typecheck": "tsc --noEmit"/);
  const tsconfig = /\{"compilerOptions"[\s\S]*?\]\}/.exec(p)![0];
  assert.equal((JSON.parse(tsconfig) as { extends?: string }).extends, undefined, "a cell of this machine has no ../../tsconfig.base.json above it");
});

test("every worker this repository ships would pass the forge's own inspection — the example it recommends included", () => {
  const genome = dirname(CELL_ROOT);
  const refused = readdirSync(genome, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => inspectDraft(join(genome, d.name)).problems.map((p) => `${d.name}: ${p}`));
  assert.deepEqual(refused, []);
});

test("a draft's tests run without the machine's secrets", () => {
  const env = draftEnv({ PATH: "/usr/bin", HOME: "/home/x", TELEGRAM_BOT_TOKEN: "t", MAIL_PASSWORD: "p", NODE_TEST_CONTEXT: "child", NODE_OPTIONS: "--import x" });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/x" });
});
