// Putting work on the wire and doing it: `tick`, `due`, `run`, `pump`.
import { join } from "node:path";
import { loadJson, type Medium } from "@stem-cell/medium";
import { PERIODS, makeTick, type Period } from "../../cell/src/pulse.js";
import { fanOut } from "../../cell/src/routing.js";
import { dueNow, validateSchedule } from "../../cell/src/schedule.js";
import { priceText, type Spend } from "../../cell/src/spend.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, cellNames, open, requireRegistry } from "./context.js";

function periodOf(text: string): Period {
  const period = PERIODS.find((p) => p === text);
  if (!period) throw new Error(`--period must be one of ${PERIODS.join(", ")}, got "${text}"`);
  return period;
}

export function tick(m: Medium, args: Args): number {
  const type = args.names[0];
  if (!type) throw new Error("stem-cell tick <type> [--period minute|hour|day|week|none]");
  const env = makeTick({ type, period: periodOf(args.text("period") ?? "day"), nowMs: Date.now() });
  // "pulse" is not a cell and owns nothing; it just hands an envelope to the contact rule
  const out = fanOut(m.delivery, requireRegistry(), "pulse", env, { recordOutput: "if-new" });
  console.log(`⏱  ${type} → delivered ${out.delivered.length ? out.delivered.join(", ") : "(nobody consumes this)"}`);
  if (out.deduped.length) console.log(`   already had it this bucket: ${out.deduped.join(", ")}`);
  // A tick nobody consumes is a typo in a cron line or a type renamed on one side only, and it
  // is INVISIBLE otherwise: the CLI succeeded, the pulse "worked", and nothing ever ran. Its own
  // exit code, not 1, so a caller can tell "nobody was listening" from "the command broke".
  if (!out.delivered.length && !out.deduped.length) {
    console.log(`   nobody consumes ${type} — nothing ran. Check the type, or the registry.`);
    return 3;
  }
  return 0;
}

export function due(m: Medium): number {
  // The scheduler, and deliberately not a daemon: cron or a systemd timer calls this once a minute
  // and the schedule — which lives with the INSTANCE, because a cadence is a fact about a machine —
  // says which occasions have come round. Every emission is keyed by its time bucket, so a daily
  // occasion asked for 1440 times a day is accepted once.
  const raw = { ...loadJson<Record<string, unknown>>(join(ROOT, "config", "schedule.json"), {}), ...loadJson<Record<string, unknown>>(join(INSTANCE, "out", "config", "schedule.json"), {}) };
  const { schedule, problems } = validateSchedule(raw);
  if (problems.length) {
    for (const p of problems) console.error(`  ✗ ${p}`);
    throw new Error("the schedule does not parse — nothing was emitted, which is better than emitting the wrong thing");
  }
  const now = Date.now();
  const due = dueNow(schedule, now);
  if (!due.length) {
    console.log("nothing is due this minute");
    return 0;
  }
  let silent = 0;
  for (const entry of due) {
    const env = makeTick({ type: entry.emit, period: entry.every, nowMs: now });
    const out = fanOut(m.delivery, requireRegistry(), "schedule", env, { recordOutput: "if-new" });
    const heard = out.delivered.length || out.deduped.length;
    if (!heard) silent++;
    console.log(
      `⏱  ${entry.emit.padEnd(28)} ${out.delivered.length ? `→ ${out.delivered.join(", ")}` : out.deduped.length ? `· already had it this ${entry.every}` : "· nobody consumes this"}`,
    );
  }
  // An occasion nobody consumes is a schedule that has outlived its cells, and it is invisible
  // otherwise: the command succeeds and nothing runs. Same exit code as a lone tick, same reason.
  return silent === due.length ? 3 : 0;
}

/** " · $0.021", " · on plan", or nothing at all when no model was asked. */
const price = (s: Spend): string => (priceText(s) ? ` · ${priceText(s)}` : "");

export async function run(m: Medium, args: Args): Promise<number> {
  const name = args.names[0];
  if (!name || !cellNames.includes(name)) throw new Error(`stem-cell run <${cellNames.join("|")}>`);
  const payload = JSON.parse(args.text("json") ?? "{}") as Record<string, unknown>;
  const cell = await open(name, m);
  const receipt = await cell.invoke(payload, { idempotencyKey: args.text("key") ?? `cli:${name}:${Date.now()}` });
  console.log(`${receipt.status === "ok" ? "✅" : receipt.status === "refused" ? "·" : "🖐"} ${name} — ${receipt.deferred ? "waits in the queue, do not send it again" : receipt.status}${receipt.error ? `: ${receipt.error}` : ""}`);
  for (const s of receipt.steps) console.log(`    ${s.name} (${s.executor}) ${s.status} ${s.ms}ms${s.resumed ? " · done by an earlier try" : ""}${s.status === "skipped" ? ` · ${s.note}` : ""}${price(s)}`);
  if (receipt.recordPath) console.log(`    record: ${receipt.recordPath}`);
  return receipt.status === "failed" ? 1 : 0;
}

export async function pump(m: Medium, args: Args): Promise<number> {
  // A misspelled name used to fall through to "every worker", which spends money on a typo.
  const asked = args.names[0];
  if (asked !== undefined && !cellNames.includes(asked)) throw new Error(`no such worker: ${asked}`);
  const names = asked ? [asked] : cellNames;
  const max = args.number("max") ?? 10;
  let handled = 0;
  let waits = 0;
  for (const name of names) {
    // `pump` with no name walks every worker. One that this machine has not granted its effects
    // must not stop the others: on a fresh clone that turned the plain `pump` into exit 1
    // (found by a clean-room agent, 2026-12-19). Named, it still fails loudly.
    let cell;
    try {
      cell = await open(name, m);
    } catch (e) {
      if (names.length === 1) throw e;
      console.log(`  · ${name}: not opened here — ${(e instanceof Error ? e.message : String(e)).split(" — ")[0]!.replace(`${name}: `, "")}`);
      continue;
    }
    const receipts = await cell.pump(max);
    for (const r of receipts) console.log(`  ${name}: ${r.status}${price(r)}${r.error ? ` — ${r.error}` : ""}`);
    handled += receipts.filter((r) => !r.deferred).length;
    waits += m.delivery.depth(name);
  }
  if (handled || !waits) console.log(handled ? `\n${handled} message(s) handled` : "\nnothing was waiting");
  if (waits) console.log(`${handled ? "" : "\n"}${waits} message(s) wait in the queue; stem-cell inbox says when they wait for money or for the model`);
  return 0;
}
