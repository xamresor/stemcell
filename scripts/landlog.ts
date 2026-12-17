#!/usr/bin/env tsx
// How long does a landing take? — per stage, per attempt, and the trend across attempts.
//
//   npx tsx scripts/landlog.ts --target ~/stem-cell
//   npx tsx scripts/landlog.ts --target ~/stem-cell --json
//   npx tsx scripts/landlog.ts --target ~/stem-cell --note preparation=45m --for <landing-id>
//   npx tsx scripts/landlog.ts --target ~/stem-cell --note "waiting-for-credentials=2h"
//
// The machine stages are timed by land.ts. The human ones are typed in, and they are the honest
// half: a first landing is dominated by gathering config, waiting for a mailbox, waiting for a
// client's IT — none of which a script can see. A report that shows only machine time would say
// "we land in 40 seconds" while the calendar says three days.
import { join, resolve } from "node:path";
import { LandingLog, summarize, medianByStage, humanMs, parseDuration, HUMAN_STAGES } from "../cell/src/landlog.js";

// v3 has no boot.ts; a report needs three flags and nothing more.
const argv = process.argv.slice(2);
const flags = {
  val: (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  },
  has: (name: string): boolean => argv.includes(name),
};

const target = resolve(flags.val("--target") ?? process.env.STEM_CELL_TARGET ?? ".");
const log = new LandingLog(join(target, "state", "landings.jsonl"));

const note = flags.val("--note");
if (note) {
  const [stage, raw] = note.split("=");
  const ms = raw ? parseDuration(raw) : undefined;
  if (!stage || ms === undefined) {
    console.error(`--note takes stage=duration, e.g. --note thinking=2h (ms|s|m|h)`);
    console.error(`the human stages worth recording: ${HUMAN_STAGES.join(" · ")}`);
    process.exit(2);
  }
  const landings = summarize(log.read());
  const landing = flags.val("--for") ?? landings.at(-1)?.landing;
  if (!landing) {
    console.error("no landing to attach this to — land something first, or pass --for <landing-id>");
    process.exit(2);
  }
  const ref = landings.find((l) => l.landing === landing);
  log.append({
    landing,
    id: ref?.id ?? "stem-cell-organism",
    version: ref?.version ?? "unknown",
    stage,
    kind: "human",
    ms,
    ok: true,
  });
  console.log(`⏱  ${stage} = ${humanMs(ms)} recorded against landing ${landing}`);
  process.exit(0);
}

const landings = summarize(log.read());
if (flags.has("--json")) {
  console.log(JSON.stringify({ target, landings, medians: medianByStage(landings) }, null, 2));
  process.exit(0);
}
if (!landings.length) {
  console.log(`no landings recorded at ${target} yet`);
  process.exit(0);
}

console.log(`⏱  landings at ${target}\n`);
for (const l of landings) {
  const mark = l.ok ? "✅" : "❌";
  console.log(`${mark} ${l.startedAt.slice(0, 16).replace("T", " ")} · ${l.version} · ${humanMs(l.totalMs)} total  (machine ${humanMs(l.machineMs)} · human ${humanMs(l.humanMs)})`);
  if (!l.humanRecorded) {
    console.log(`     ⚠️  human time not recorded — this is the machine's half only. Add yours:`);
    console.log(`         scripts/landlog.ts --target <t> --for ${l.landing} --note thinking=2h`);
  }
  for (const s of l.stages) {
    console.log(`     ${s.ok ? " " : "✗"} ${s.stage.padEnd(16)} ${humanMs(s.ms).padStart(9)}  ${s.kind === "human" ? "· hand-entered" : ""}${s.note ? ` · ${s.note}` : ""}`);
  }
  console.log("");
}

console.log("median per stage (slowest first):");
for (const m of medianByStage(landings)) {
  console.log(`  ${m.stage.padEnd(16)} ${humanMs(m.medianMs).padStart(9)}  n=${m.n}${m.kind === "human" ? "  · hand-entered" : ""}`);
}
const complete = landings.filter((l) => l.humanRecorded);
const totals = (complete.length ? complete : landings).map((l) => l.totalMs).sort((a, b) => a - b);
console.log(
  `\nbest ${humanMs(totals[0]!)} · worst ${humanMs(totals.at(-1)!)} · ${landings.length} landing(s) recorded` +
    (complete.length === landings.length
      ? ""
      : `\n⚠️  ${landings.length - complete.length} of them count machine time only — the honest landing figure includes` +
        `\n    thinking, planning, agreeing and waiting (${HUMAN_STAGES.join(", ")}), which no script can see.`),
);
console.log(`\nA number to compress, not to admire: the stage at the top of that list is the next thing to fix.`);
