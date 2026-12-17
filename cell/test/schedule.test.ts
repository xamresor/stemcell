// The schedule. Its job is to keep a cadence OUT of a cartridge, and the tests are mostly about refusals.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dueNow, validateSchedule } from "../src/schedule.js";
import { makeTick } from "../src/pulse.js";
import { idemOf } from "../src/envelope.js";

// Local hours on purpose: `atHour` means "03:00 where this machine lives", because that is what somebody
// picking a quiet hour means. Building the instant from a UTC string would test the machine's timezone.
const at = (hour: number) => new Date(2026, 7, 2, hour, 30, 0).getTime();

test("the shipped schedule parses, and every entry says WHY it exists", () => {
  const raw = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "schedule.json"), "utf8")) as Record<string, unknown>;
  const { schedule, problems } = validateSchedule(raw);
  assert.deepEqual(problems, []);
  assert.ok(schedule.entries.length >= 4);
  for (const e of schedule.entries) {
    assert.ok(e.why, `${e.emit} should say why it runs when it runs — the next person to read this file is not us`);
    // an occasion names WHAT happened. A cadence in a type would put a machine's fact in a cartridge.
    assert.ok(!/minute|hourly|daily|weekly/.test(e.emit), `${e.emit} names a cadence, not an occasion`);
  }
});

test("a schedule that does not parse emits nothing rather than the wrong thing", () => {
  assert.match(validateSchedule({}).problems[0]!, /expected \{ entries/);
  assert.match(validateSchedule({ entries: [{ every: "day" }] }).problems[0]!, /emit: an occasion type is required/);
  assert.match(validateSchedule({ entries: [{ emit: "t", every: "fortnight" }] }).problems[0]!, /every: one of/);
  assert.match(validateSchedule({ entries: [{ emit: "t", every: "day", atHour: 25 }] }).problems[0]!, /0–23/);
  // an hour on a minute-by-minute occasion is a misunderstanding, not a detail to ignore
  assert.match(validateSchedule({ entries: [{ emit: "t", every: "minute", atHour: 3 }] }).problems[0]!, /only meaningful for/);
  // and a bad entry does not take the good ones with it
  const mixed = validateSchedule({ entries: [{ emit: "good", every: "hour" }, { emit: "", every: "hour" }] });
  assert.equal(mixed.schedule.entries.length, 1);
  assert.equal(mixed.problems.length, 1);
});

test("atHour is the only thing that holds an occasion back", () => {
  const { schedule } = validateSchedule({
    entries: [
      { emit: "task.comms.poll_due", every: "minute" },
      { emit: "task.ops.sweep_due", every: "hour" },
      { emit: "task.ops.retention_due", every: "day", atHour: 3 },
    ],
  });
  assert.deepEqual(dueNow(schedule, at(3)).map((e) => e.emit), ["task.comms.poll_due", "task.ops.sweep_due", "task.ops.retention_due"]);
  assert.deepEqual(dueNow(schedule, at(14)).map((e) => e.emit), ["task.comms.poll_due", "task.ops.sweep_due"]);
});

test("being called too often is free: the bucket is the identity, so a repeat is one occasion", () => {
  const day = Date.parse("2026-08-02T03:00:00.000Z");
  const keys = new Set<string>();
  // cron calls `due` every minute; a daily occasion is asked for 1440 times and must be accepted once
  for (let i = 0; i < 60; i++) {
    const env = makeTick({ type: "task.ops.retention_due", period: "day", nowMs: day + i * 60_000 });
    keys.add(idemOf(env));
  }
  assert.equal(keys.size, 1, "a scheduler that remembers is a scheduler that can forget — the bucket remembers instead");

  // and the next day is a different occasion
  const tomorrow = makeTick({ type: "task.ops.retention_due", period: "day", nowMs: day + 86_400_000 });
  assert.notEqual(idemOf(tomorrow), [...keys][0]);
});

test("one occasion, three paces: a window of hours in a named zone picks which entry is due (2026-11-03)", () => {
  const { schedule, problems } = validateSchedule({
    entries: [
      { emit: "scan", every: "five", fromHour: 8, toHour: 18, tz: "Europe/Riga" },
      { emit: "scan", every: "quarter", fromHour: 18, toHour: 23, tz: "Europe/Riga" },
      { emit: "scan", every: "quarter", fromHour: 7, toHour: 8, tz: "Europe/Riga" },
      { emit: "scan", every: "half", fromHour: 23, toHour: 7, tz: "Europe/Riga" },
    ],
  });
  assert.deepEqual(problems, []);
  // November: Riga is UTC+2
  const riga = (h: number) => Date.parse(`2026-11-03T${String((h + 22) % 24).padStart(2, "0")}:10:00.000Z`);
  const pace = (h: number) => dueNow(schedule, riga(h)).map((e) => e.every);
  assert.deepEqual(pace(8), ["five"]);
  assert.deepEqual(pace(17), ["five"]);
  assert.deepEqual(pace(18), ["quarter"]);
  assert.deepEqual(pace(7), ["quarter"]);
  assert.deepEqual(pace(23), ["half"]);
  assert.deepEqual(pace(3), ["half"]);
  // every hour of the day has exactly one pace
  for (let h = 0; h < 24; h++) assert.equal(pace(h).length, 1, `hour ${h}`);
});

test("five and half are buckets of 5 and 30 minutes", () => {
  const t = Date.parse("2026-11-03T10:00:00.000Z");
  const count = (period: "five" | "half") =>
    new Set(Array.from({ length: 60 }, (_, i) => idemOf(makeTick({ type: "scan", period, nowMs: t + i * 60_000 })))).size;
  assert.equal(count("five"), 12);
  assert.equal(count("half"), 2);
});

test("a window is checked like everything else", () => {
  assert.match(validateSchedule({ entries: [{ emit: "t", every: "five", fromHour: 8 }] }).problems[0]!, /come together/);
  assert.match(validateSchedule({ entries: [{ emit: "t", every: "five", fromHour: 8, toHour: 25 }] }).problems[0]!, /0–24/);
  assert.match(validateSchedule({ entries: [{ emit: "t", every: "day", fromHour: 8, toHour: 18 }] }).problems[0]!, /only meaningful/);
  assert.match(validateSchedule({ entries: [{ emit: "t", every: "five", tz: "Mars/Olympus" }] }).problems[0]!, /time zone/);
});
