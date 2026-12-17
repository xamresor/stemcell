#!/usr/bin/env tsx
// One organism, several businesses — smoke, and optionally a real seed run per business.
//
//   npx tsx harness/playgrounds/run.ts                       smoke only: free, no model
//   npx tsx harness/playgrounds/run.ts --with-seed           …and let an agent BUILD for each
//   npx tsx harness/playgrounds/run.ts --only ticket-triage --with-seed --cap-usd 5
//   npx tsx harness/playgrounds/run.ts --random 42           a different generated business
//   npx tsx harness/playgrounds/run.ts --keep                leave the instances on disk
//
// Smoke asks: does one artifact boot for businesses it was not shaped for, side by side, without
// leaking between them? The seed stage asks the harder question — can an agent BUILD what each
// business needs — and it is graded from disk, never from the agent's own report.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Spool } from "../../medium/src/index.js";

// v3 has no boot.ts; this suite needs five flags and nothing more.
const argv = process.argv.slice(2);
const flags = {
  val: (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  },
  num: (name: string, dflt: number): number => {
    const v = flags.val(name);
    const n = Number(v);
    return v !== undefined && Number.isFinite(n) ? n : dflt;
  },
  has: (name: string): boolean => argv.includes(name),
};
import { all, type Playground } from "./playgrounds.js";
import { cellsIn, gradeSeed, runSeed, type GradeCheck, type SeedOutcome } from "./seed.js";

const ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const LAB = join(ROOT, "harness", "playgrounds", "instances");

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Free half: give the playground its own instance and prove the organism boots there, alone. */
function smoke(pg: Playground): { pg: Playground; checks: Check[] } {
  const instance = join(LAB, pg.slug);
  rmSync(instance, { recursive: true, force: true });
  mkdirSync(join(instance, "out", "config", "cells"), { recursive: true });
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string): void => void checks.push({ name, ok, detail });

  writeFileSync(
    join(instance, "TASK.md"),
    `# ${pg.slug}\n\n${pg.business}\n\n## What they want\n${pg.task}\n\n## Must cover\n${pg.mustCover
      .map((m) => `- ${m}`)
      .join("\n")}\n\n## Absent here\n${pg.absent.map((m) => `- ${m}`).join("\n")}\n\n## Contract\nconsumes: ${pg.contract.consumes.join(
      ", ",
    )}\nproduces: ${pg.contract.produces.join(", ")}\n`,
  );

  // This machine's say: nothing needing credentials or an external corpus runs in a playground. It is
  // the target's own config layer doing it, which is the point — the artifact is not touched.
  for (const off of ["telegram-gateway", "doc-search", "code-graph", "jira-spec-drafter", "day-brief", "cell-smith"]) {
    writeFileSync(join(instance, "out", "config", "cells", `${off}.json`), JSON.stringify({ enabled: false, _why: `not part of ${pg.slug}` }, null, 2));
  }

  try {
    // "would every cell work here" — the same question the landing gate asks, in an instance that has
    // never seen this organism
    execFileSync("npx", ["tsx", "scripts/stem-cell.ts", "health", "--instance", instance], { cwd: ROOT, stdio: "pipe", timeout: 180_000 });
    add("organism boots here", true, "stem-cell health");
  } catch (e) {
    add("organism boots here", false, String((e as { stdout?: Buffer }).stdout ?? e).split("\n").slice(-2).join(" ").slice(0, 120));
  }
  add("instance has its own state", existsSync(join(instance, "out")), instance);

  try {
    // One OCCASION, delivered by the contact rule into THIS instance's spool and nobody else's. The
    // nurse's sweep is the occasion used here because it is free and something consumes it — a type
    // nobody listens to would exit 3 and prove nothing about isolation.
    execFileSync("npx", ["tsx", "scripts/stem-cell.ts", "tick", "task.ops.sweep_due", "--period", "none", "--instance", instance], {
      cwd: ROOT,
      stdio: "pipe",
      timeout: 60_000,
    });
    const bus = new Spool(join(instance, "out", "bus.sqlite"));
    add("tick lands in this instance", bus.depth("nurse") > 0, `nurse backlog ${bus.depth("nurse")}`);
    bus.close();
  } catch (e) {
    add("tick lands in this instance", false, String(e).slice(0, 120));
  }
  return { pg, checks };
}

/**
 * Isolation is a property BETWEEN playgrounds, so it is checked once they all exist.
 *
 * Each smoke enqueues one tick into its own instance. If any instance holds more than the one it was
 * given, something is writing across instances — which would make every other result meaningless.
 */
function crossTalk(slugs: string[]): string[] {
  const leaks: string[] = [];
  for (const slug of slugs) {
    const busPath = join(LAB, slug, "out", "bus.sqlite");
    if (!existsSync(busPath)) continue;
    const bus = new Spool(busPath);
    const depth = bus.depth("nurse");
    bus.close();
    if (depth > 1) leaks.push(`${slug} holds ${depth} ticks and was given one`);
  }
  return leaks;
}

async function main(): Promise<void> {
  const only = flags.val("--only");
  const chosen = all([flags.num("--random", 1)]).filter((p) => !only || p.slug === only);
  if (!chosen.length) {
    console.error(`no playground named "${only}"`);
    process.exit(2);
  }

  const results = chosen.map(smoke);
  const leaks = crossTalk(results.map((r) => r.pg.slug));

  const withSeed = flags.has("--with-seed");
  const capUsd = flags.num("--cap-usd", 5);
  const seeded = new Map<string, { outcome: SeedOutcome; grade: GradeCheck[] }>();

  if (withSeed) {
    console.log(`🌱 seed stage · ${results.length} playground(s) · cap $${capUsd.toFixed(2)} each · baseline ${cellsIn(ROOT).length} cells\n`);
    for (const { pg } of results) {
      process.stdout.write(`   ${pg.slug}… `);
      const outcome = runSeed(pg, ROOT, join(LAB, pg.slug), {
        capUsd,
        model: flags.val("--model") ?? "sonnet",
        timeoutMs: flags.num("--timeout-min", 20) * 60_000,
      });
      const grade = await gradeSeed(pg, ROOT, outcome.newCells, outcome.dirtyBefore);
      seeded.set(pg.slug, { outcome, grade });
      console.log(
        `$${outcome.costUsd.toFixed(2)} · ${(outcome.ms / 1000).toFixed(0)}s · ${outcome.newCells.join(", ") || "nothing built"}${outcome.error ? ` · ${outcome.error}` : ""}`,
      );
    }
    console.log("");
  }

  console.log("🌍 playgrounds — one organism, several businesses\n");
  let failed = 0;
  for (const { pg, checks } of results) {
    const seedGrade = seeded.get(pg.slug);
    const ok = checks.every((c) => c.ok) && (seedGrade ? seedGrade.grade.every((g) => g.ok) : true);
    if (!ok) failed++;
    console.log(`${ok ? "✅" : "❌"} ${pg.slug}`);
    console.log(`     ${pg.business}`);
    for (const c of checks) console.log(`     ${c.ok ? "·" : "✗"} ${c.name.padEnd(28)} ${c.detail}`);
    if (seedGrade) {
      console.log(
        `     — seed: $${seedGrade.outcome.costUsd.toFixed(2)} · ${(seedGrade.outcome.ms / 1000).toFixed(0)}s${seedGrade.outcome.error ? ` · ${seedGrade.outcome.error}` : ""}`,
      );
      for (const g of seedGrade.grade) console.log(`     ${g.ok ? "·" : "✗"} ${g.name.padEnd(28)} ${g.detail}`);
    } else {
      console.log(`     ⏳ business checks pending (add --with-seed): ${pg.mustCover.join(" · ")}`);
    }
    console.log("");
  }

  console.log(leaks.length ? `❌ instances leaked into each other: ${leaks.join(", ")}` : "✅ no cross-talk between instances");
  if (flags.has("--keep")) console.log(`\ninstances kept at ${LAB}`);
  else rmSync(LAB, { recursive: true, force: true });

  const spent = [...seeded.values()].reduce((s, r) => s + r.outcome.costUsd, 0);
  console.log(
    `\n${failed || leaks.length ? "❌" : "✅"} ${results.length - failed}/${results.length} playgrounds clean` +
      (withSeed ? ` · seed spent $${spent.toFixed(2)}` : "") +
      (withSeed
        ? `\n\nA green seed grade means: a valid, tested, healthy cell that speaks the declared types.` +
          `\nIt does NOT mean the business would be happy — no script judges that, and the cells the` +
          `\nseed leaves behind stay unregistered until a human reads them.`
        : `\n\nSmoke only. The business checks stay pending until --with-seed builds the cells.`),
  );
  process.exit(failed || leaks.length ? 1 : 0);
}

void main();
