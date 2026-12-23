// Who lets learned code answer (2026-12-23): a person who has seen the code and its record, or the sum, where the owner
// has said what a mistake costs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, MemoryDelivery, MemoryJournal, fixedClock, type PurePort } from "@stem-cell/medium";
import { Cell, keepVersion, learnedOf, makeEnvelope, type StepContext } from "@stem-cell/cell";
import tell, { chanceOfMistake } from "../steps/tell.js";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAM = { agreed: 4, differed: 0, unsure: 1, failed: 0 };
const LOOK = {
  cell: "lead-triage",
  step: "judge",
  standing: { version: 2, runs: 20, usd: 0.4 },
  source: "export default () => 1;",
  version: { n: 2, exam: EXAM },
  shadow: { judged: 10, matched: 10, unsure: 3 },
};
const say = (look: object | undefined, config: object = {}, more: object = {}) => {
  const ctx = { runId: "r", messageKey: "m", cell: "step-switch", type: "task.ops.step_codifiable", input: {}, state: { ...(look ? { look } : {}) }, config, ...more } as unknown as StepContext;
  return (tell(ctx).output as { emit: { type: string; payload: Record<string, unknown>; idempotency_key?: string }[] }).emit;
};

test("the owner sees the code, its record and what a word of it may give away, with three buttons", () => {
  const [asked, ...rest] = say({ ...LOOK, version: { ...LOOK.version, single: ["petersone"] } });
  assert.deepEqual([asked!.type, rest.length], ["task.human.decision_requested", 0]);
  const p = asked!.payload;
  assert.deepEqual([p.id, p.options, p.subject], ["learned:lead-triage/judge:2", ["on", "trying", "off"], { learned: { cell: "lead-triage", step: "judge", version: 2 } }]);
  assert.equal(
    p.detail,
    "The code has given the model's answer 10 time(s) out of 10. 3 time(s) it was not sure, and there the model would still be asked.\n" +
      "At its exam, on answers that its writer had not seen: 4 of 5.\n" +
      "So far, count on up to 6.3% wrong answers.\n" +
      "One answer of the model costs $0.0200 here. It would go on checking one answer in 20.\n" +
      "These words of the code stand in one single letter, and like a name or a number: petersone. Is each of them a rule, or somebody's?\n\n" +
      "export default () => 1;",
  );
});

test("in the owner's language, and with the owner's own share of checks", () => {
  const [asked] = say(LOOK, { language: "ru", policy: { codability: { check: 0.1 } } });
  assert.equal(asked!.payload.title, "Может ли код отвечать вместо модели? lead-triage/judge");
  assert.deepEqual(asked!.payload.labels, { on: "пусть отвечает", trying: "пусть ещё учится", off: "никогда" });
  assert.match(String(asked!.payload.detail), /Каждый 10-й ответ кода она проверит и дальше/);
});

test("the price of a mistake: the code begins by itself when its mistakes cost less than asking the model does", () => {
  assert.equal(chanceOfMistake(LOOK), 1 / 16);
  const [due] = say(LOOK, { mistake: { "lead-triage/judge": 0.1 } });
  assert.deepEqual([due!.type, due!.payload.chose, due!.payload.subject], ["task.step.switch_due", "on", { learned: { cell: "lead-triage", step: "judge", version: 2 } }]);
  assert.match(String(due!.payload.decidedBy), /a mistake costs \$0\.1 here and comes at most once in 16 answers, and the model takes \$0\.0200 for each/);
  assert.equal(say(LOOK, { mistake: { "lead-triage/judge": 5 } })[0]!.type, "task.human.decision_requested", "a dear mistake wants more proof than ten runs");
  assert.equal(say({ ...LOOK, shadow: { judged: 1000, matched: 1000 } }, { mistake: { "lead-triage/judge": 5 } })[0]!.type, "task.step.switch_due", "and a thousand are enough");
  assert.equal(say(LOOK, { mistake: { "another/step": 0.1 } })[0]!.type, "task.human.decision_requested");
  assert.equal(say({ ...LOOK, standing: { version: 2, runs: 20, usd: 0 } }, { mistake: { "lead-triage/judge": 0.1 } })[0]!.type, "task.human.decision_requested", "a model that costs nothing leaves nothing to win");
});

test("code from another machine: the owner hears whose it is, and no sum switches it on", () => {
  const [asked, ...rest] = say({ ...LOOK, version: { ...LOOK.version, given: "7b0873de6519acc4" }, shadow: { judged: 1000, matched: 1000 } }, { mistake: { "lead-triage/judge": 0.1 } });
  assert.deepEqual([asked!.type, rest.length], ["task.human.decision_requested", 0], "a trap does well in a thousand ordinary runs");
  assert.match(String(asked!.payload.detail), /written on another machine, 7b08-73de-6519-acc4\./);
});

/** The jail itself is tried in cell/test/pure.test.ts. */
const pure: PurePort = { answer: async ({ questions }) => questions.map(() => ({ said: 1, ran: [0, 1] })) };

async function desk() {
  const root = mkdtempSync(join(tmpdir(), "switch-"));
  mkdirSync(join(root, "genome", "thinker"), { recursive: true });
  writeFileSync(
    join(root, "genome", "thinker", "cell.toml"),
    'name = "thinker"\ndomain = "demo"\nworkflow = "think"\nconsumes = ["task.demo.asked"]\nproduces = []\nqueue_limit = 5\nmax_runs_per_hour = 5\nneeds = ["delivery", "journal", "budget", "clock", "model"]\n[budget]\nmax_usd_per_run = 1\n[[steps]]\nname = "sort"\nexecutor = "ai"\nprompt = "{{input.text}}"\n',
  );
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "step-switch.json"), JSON.stringify({ enabled: true }));
  const clock = fixedClock();
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock, pure };
  for (const source of ["export default () => 1;", "export default () => 2;"]) keepVersion(root, "thinker", "sort", { source, question: "q", at: new Date(clock.now()).toISOString(), from: 9, exam: EXAM });
  const cell = await Cell.open({ cellRoot: HERE, orgRoot: root, instanceRoot: root, medium, grants: ["territory.write"] });
  const hears = async (type: string, payload: Record<string, unknown>) => {
    assert.ok(cell.offer(makeEnvelope({ type, payload, source: "test", idempotencyKey: `m${clock.now()}`, now: () => clock.now() })).accepted);
    const [r] = await cell.pump();
    clock.advance(1000);
    assert.equal(r!.status, "ok", r!.error);
    return learnedOf(root, "thinker", "sort")!;
  };
  return { hears, close: () => (medium.budget.close(), rmSync(root, { recursive: true, force: true })) };
}

test("a yes is for the code that was shown; never and go on are for the step", async () => {
  const d = await desk();
  const about = (version: number) => ({ learned: { cell: "thinker", step: "sort", version } });
  assert.deepEqual((({ state, use }) => [state, use])(await d.hears("task.ops.step_codifiable", { cell: "thinker", step: "sort" })), ["trying", 2], "asking changes nothing");
  assert.deepEqual((({ state, use }) => [state, use])(await d.hears("task.human.decided", { id: "x", chose: "trying", subject: about(1) })), ["trying", 2]);
  assert.deepEqual((({ state, use }) => [state, use])(await d.hears("task.human.decided", { id: "x", chose: "on", subject: about(1), decidedBy: "roman" })), ["on", 1]);
  assert.deepEqual((({ state, use }) => [state, use])(await d.hears("task.human.decided", { id: "letter:1", chose: "off", subject: { kind: "letter", letter: "1" } })), ["on", 1], "a decision about somebody's letter");
  assert.deepEqual((({ state }) => state)(await d.hears("task.human.decided", { id: "x", chose: "off", subject: about(1) })), "off");
  assert.deepEqual((({ state, use }) => [state, use])(await d.hears("task.step.switch_due", { chose: "on", subject: about(2), decidedBy: "the price of a mistake" })), ["on", 2]);
  d.close();
});
