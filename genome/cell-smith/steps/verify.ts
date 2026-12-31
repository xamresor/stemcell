// verify — evidence wins, applied to construction.
//
// The drafting step ends by claiming `{"status":"done"}`. This step ignores that entirely and asks the
// artifact questions it cannot talk its way around. A failure QUARANTINES: the files stay where they are
// for a person to read, the registry is never touched, and the run is needs_human. Nothing half-built
// enters the catalogue.
//
// The list changed for v3, and the change IS the re-teaching. v2 demanded `src/run.ts` and `src/cell.ts`
// from every draft — the two files that made fourteen cells carry plumbing. A v3 cell has a manifest, a
// config, its genome under steps/ and its tests; the smallest legal cell (spool-janitor) has no code at
// all. So the mandatory list shrank, and one check was added that matters more than all of them: NO CODE
// OUTSIDE steps/. That is the same rule `scripts/lint-layers.ts` enforces on the repository, applied to
// the draft before it is allowed in — otherwise the forge would happily reintroduce, one cartridge at a
// time, exactly what the re-cut removed.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { checkCell, linkEngine, loadManifest, type StepContext, type StepResult } from "@stem-cell/cell";

/**
 * Without these a cell is not a cell. Note what is NOT here: run.ts, cell.ts — those were v2's plumbing.
 *
 * `tsconfig.json` IS here since 2026-08-20, and it earned its place: the day the genome layer finally got
 * a typecheck it turned up 31 errors across ten cells, all of them invisible for months because no
 * cartridge asked to be checked. A forge that can produce an unchecked cartridge reintroduces that one
 * folder at a time, which is exactly the mistake cell-smith exists to prevent.
 */
export const REQUIRED_FILES = ["cell.toml", "config.json", "package.json", "tsconfig.json"];

/** Anything executable outside these is machinery that leaked into a cartridge. */
const CODE = /\.(ts|js|mjs|cjs|py|sh)$/;
const CODE_HOMES = ["steps", "test"];

export interface DraftProblems {
  problems: string[];
  testFiles: string[];
}

function walk(dir: string, base = dir, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "out" || name === "runs") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, base, acc);
    else acc.push(relative(base, full).split("\\").join("/"));
  }
  return acc;
}

/**
 * The part that needs no process: what is missing, what is code where code may not be, and which tests
 * exist. A cell is born with tests — a draft without them is a draft nobody can trust twice.
 */
export function inspectDraft(targetDir: string): DraftProblems {
  const problems = REQUIRED_FILES.filter((f) => !existsSync(join(targetDir, f))).map((f) => `missing ${f}`);

  for (const rel of walk(targetDir)) {
    if (!CODE.test(rel)) continue;
    const top = rel.split("/")[0]!;
    if (CODE_HOMES.includes(top)) continue;
    problems.push(`${rel}: a cell contains no code outside steps/ — that is machinery, and it belongs in layer 2 (invariant 2)`);
  }

  // A package that declares no typecheck is a package the gate walks past. Cheap to check, and it is the
  // difference between "the layer is checked" and "the layer is checked except for whatever was forged".
  const pkgPath = join(targetDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      if (!pkg.scripts?.["typecheck"]) problems.push("package.json: no `typecheck` script — a cartridge nobody typechecks is how a whole layer rots quietly");
      if (!pkg.scripts?.["test"]) problems.push("package.json: no `test` script — the tests exist and nothing runs them");
    } catch {
      problems.push("package.json: not valid JSON");
    }
  }

  const testDir = join(targetDir, "test");
  const testFiles = existsSync(testDir) ? readdirSync(testDir).filter((f) => /\.test\.(ts|mjs)$/.test(f)) : [];
  if (!testFiles.length) problems.push("no tests — a cell is born with them");
  return { problems, testFiles };
}

/**
 * What a draft's tests may see of our environment: enough to start Node, and no secret.
 *
 * A model wrote this code minutes ago and nobody has read it, while this process holds the machine's .env —
 * bot tokens, a mail password, a marketplace session. So the names are listed rather than the bad ones
 * removed. It is not a jail: the tests still run as this user and can read files.
 *
 * NODE_TEST_CONTEXT must stay out for another reason: with it the nested runner reports UP to the parent
 * instead of failing and exits 0, and a red cell would be accepted as green.
 */
export function draftEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ"];
  return Object.fromEntries(names.flatMap((n) => (env[n] === undefined ? [] : [[n, env[n]]])));
}

/** Asynchronous on purpose: a blocking call would stop the timer that keeps this run's message ours. */
async function run(bin: string, args: string[], cwd: string, timeoutMs = 5 * 60_000): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await promisify(execFile)(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: draftEnv(process.env) });
    return { ok: true, output: `${stdout}${stderr}` };
  } catch (e) {
    const { stdout = "", stderr = "", message } = e as Error & { stdout?: string; stderr?: string };
    return { ok: false, output: `${stdout}${stderr}` || message };
  }
}

export default async function verify(ctx: StepContext): Promise<StepResult> {
  const name = String(ctx.input.name ?? "").trim();
  const orgRoot = join(ctx.paths.cellRoot, "..", "..");
  // where the draft step wrote it (`files_to`): the instance, which is the checkout only on a workstation
  const targetDir = join(ctx.paths.instanceRoot, "genome", name);
  linkEngine(orgRoot, ctx.paths.instanceRoot); // so the draft's tests can import the engine from there
  const tsx = join(orgRoot, "node_modules", ".bin", "tsx");

  const { problems, testFiles } = inspectDraft(targetDir);
  if (problems.length) return { needsHuman: `the draft is not a cell yet: ${problems.join("; ")}` };

  // does it parse? loadManifest also enforces invariant 9's quotas, the effect catalogue and the
  // maintain/observe/serve catalogues — a manifest that lies does not survive this line
  let manifest;
  try {
    manifest = loadManifest(join(targetDir, "cell.toml"));
  } catch (e) {
    return { needsHuman: `the manifest does not parse: ${String(e).split("\n").slice(0, 4).join(" ")}` };
  }
  if (manifest.name !== name) return { needsHuman: `the manifest calls itself "${manifest.name}" but the request was "${name}"` };
  for (const t of String(ctx.input.consumes ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!manifest.consumes.includes(t)) return { needsHuman: `the manifest does not consume the requested type "${t}"` };
  }
  for (const t of String(ctx.input.produces ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!manifest.produces.includes(t)) return { needsHuman: `the manifest does not produce the requested type "${t}"` };
  }

  // do its tests pass? A drafted cell has no node_modules of its own; borrow the organism's loader
  // rather than installing one per draft and making every forge a minute slower.
  if (!existsSync(tsx)) return { needsHuman: `cannot run the draft's tests: no loader at ${tsx} (run npm install at the organism root)` };
  const tests = await run(tsx, ["--test", ...testFiles.map((f) => join("test", f))], targetDir);
  if (!tests.ok) return { needsHuman: `the drafted cell's own tests fail:\n${tests.output.split("\n").slice(-25).join("\n")}` };

  // would the organism call it healthy? Declared effects granted, step modules present, declared paths
  // there — the same questions the landing gate asks before switching a release.
  const health = await checkCell({
    manifest,
    config: {},
    paths: { cellRoot: targetDir, cellOut: join(targetDir, "out"), cellRuns: join(targetDir, "runs"), instanceRoot: ctx.paths.instanceRoot },
    enabled: true,
    grants: manifest.effects, // the FORGE grants what the draft declares; the deployment decides later
  });
  if (!health.ok) {
    const bad = health.probes.filter((p) => !p.ok).map((p) => `${p.label}${p.detail ? ` (${p.detail})` : ""}`).join(" · ");
    return { needsHuman: `the drafted cell is unhealthy: ${bad}` };
  }

  return {
    output: {
      emit: [
        {
          type: "task.cell.built",
          payload: { cell: manifest.name, domain: manifest.domain, ...(manifest.workflow ? { workflow: manifest.workflow } : {}), steps: manifest.steps.map((s) => `${s.name}:${s.executor}`), tests: testFiles.length },
          // the identity of the news is the cell that now exists, not the request that asked for it
          idempotency_key: `cell-built:${manifest.name}`,
        },
      ],
      name: manifest.name,
      steps: manifest.steps.map((s) => `${s.name}:${s.executor}`),
      tests: testFiles.length,
    },
    // the engine re-checks these exist: a cell that "was written" but is not on disk is needs_human
    evidence: REQUIRED_FILES.map((f) => join(targetDir, f)),
  };
}
