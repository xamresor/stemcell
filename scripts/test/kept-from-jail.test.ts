// What a worker writes in the jail has to be there when the jail is gone (2026-12-23). The first real run of cell-smith in
// it said "ok" and cost 39 cents, and the new worker was nowhere: its files had gone into a folder of the jail's own.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collect } from "@stem-cell/medium";
import { canJail } from "../../cell/src/sandbox.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const skip = !canJail() && "bubblewrap is not usable here";

/** An install at `at`, below a home of its own, with one worker, a stand-in for the model and the jail switched on. */
function install(t: TestContext, at: string, name: string, manifest: string, steps: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "kept-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, body: string): string => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), body);
    return join(dir, file);
  };
  put("home/.keep", "");
  const answer = JSON.stringify({ result: "=== file: notes/a.txt ===\nhello\n=== end ===", total_cost_usd: 0.01 });
  chmodSync(put("bin/claude", `#!/bin/sh\necho asked >> ${dir}/asked\ncat <<'EOF'\n${answer}\nEOF\n`), 0o755);
  put(`${at}/genome/${name}/cell.toml`, `name = "${name}"\ndomain = "demo"\nworkflow = "${name}"\nproduces = []\n${manifest}`);
  for (const [file, body] of Object.entries(steps)) put(`${at}/genome/${name}/steps/${file}`, body);
  const settings = (sandbox: object = {}): string => put(`${at}/out/config/organism.json`, JSON.stringify({ effects_allow: ["territory.write"], sandbox: { mode: "bwrap", ...sandbox } }));
  settings();
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  const env = { ...rest, HOME: join(dir, "home"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, STEM_CELL_INSTANCE: join(dir, at), STEM_CELL_MODEL_CMD: "claude" };
  return {
    dir, settings,
    async run(input: object): Promise<string> {
      const r = await collect(spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), "run", name, "--json", JSON.stringify(input)], { cwd: ROOT, env }), { timeoutMs: 60_000, label: "run" });
      return `${r.stdout}${r.stderr}`;
    },
  };
}

const MAKER = `consumes = ["task.demo.wanted"]
needs = ["delivery", "journal", "clock", "model", "budget"]
effects = ["territory.write"]
queue_limit = 10
max_runs_per_hour = 10

[budget]
max_usd_per_run = 1.0

[[steps]]
name = "draft"
executor = "ai"
files_to = "{{paths.instanceRoot}}/genome/{{input.name}}"
prompt = "Make {{input.name}}."

[[steps]]
name = "look"
executor = "code"
module = "steps/look.mjs"
`;
const LOOK = "export default async (ctx) => ({ output: {}, evidence: ctx.state.draft.files });\n";

for (const [where, at] of [["below home, where the installer puts it", "home/stem-cell/state"], ["in a folder that the jail has one of its own of", "state"]] as const) {
  test(`a worker made in the jail is there afterwards, with the install ${where}`, { skip }, async (t) => {
    const m = install(t, at, "maker", MAKER, { "look.mjs": LOOK });
    const said = await m.run({ name: "newcomer" });
    assert.match(said, /✅ maker/, said);
    assert.equal(readFileSync(join(m.dir, at, "genome", "newcomer", "notes", "a.txt"), "utf8"), "hello\n");
  });
}

test("a file for a folder that the jail does not open is not lost in silence, and the owner is told how to open it", { skip }, async (t) => {
  const at = "home/stem-cell/state";
  const writer = 'consumes = ["task.demo.report"]\nneeds = ["delivery", "journal", "clock"]\neffects = ["territory.write"]\n\n[[steps]]\nname = "write"\nexecutor = "code"\nmodule = "steps/write.mjs"\n';
  const write = `import { mkdirSync, writeFileSync } from "node:fs";
export default async (ctx) => { mkdirSync(ctx.input.to, { recursive: true }); writeFileSync(ctx.input.to + "/r.txt", "done"); return { output: {}, evidence: [ctx.input.to + "/r.txt"] }; };\n`;
  const m = install(t, at, "writer", writer, { "write.mjs": write });
  const to = join(m.dir, "home", "reports");
  mkdirSync(to);
  const refused = await m.run({ to });
  assert.match(refused, /writer — failed/, refused);
  assert.ok(refused.includes(`"sandbox": {"writable": {"writer": ["${to}`), refused);
  assert.ok(!existsSync(join(to, "r.txt")));
  m.settings({ writable: { writer: [to] } });
  assert.match(await m.run({ to }), /✅ writer/);
  assert.equal(readFileSync(join(to, "r.txt"), "utf8"), "done");
});
