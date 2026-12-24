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
  standing: { version: 2, usdEach: 0.02 },
  source: "export default () => 1;",
  version: { n: 2, exam: EXAM },
  shadow: { judged: 10, matched: 10, unsure: 3 },
  goal: { goal: 95, sample: 10 },
  checks: { first: 3, later: 20 },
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
    "The code has given the model's answer 10 time(s) out of 10, and the goal is 95%. 3 time(s) it was not sure, and there the model would still be asked.\n" +
      "At its exam, on answers that its writer had not seen: 4 of 5.\n" +
      "So far, count on up to 8.3% wrong answers.\n" +
      "One answer of the model costs $0.0200 here. It would check one answer of the code in 3 until there are 10 checks, and one in 20 after that.\n" +
      "These words of the code stand in one single letter, and like a name or a number: petersone. Is each of them a rule, or somebody's?\n" +
      "To have the code of this worker begin by itself as soon as it has reached the goal: stem-cell learned lead-triage --goal 95\n\n" +
      "export default () => 1;",
  );
});

test("in the owner's language, and with the owner's own share of checks", () => {
  const said = (checks: object): string => String(say({ ...LOOK, checks }, { language: "ru" })[0]!.payload.detail);
  const [asked] = say(LOOK, { language: "ru" });
  assert.equal(asked!.payload.title, "Может ли код отвечать вместо модели? lead-triage/judge");
  assert.deepEqual(asked!.payload.labels, { on: "пусть отвечает", trying: "пусть ещё учится", off: "никогда" });
  assert.match(said({ first: 3, later: 10 }), /Она проверит каждый 3-й ответ кода, пока не наберёт 10, а потом каждый 10-й\./);
  assert.match(said({ first: 2, later: 2 }), /Она проверит и дальше каждый 2-й ответ кода\./);
  assert.match(said({ first: 0, later: 0 }), /Проверять код она больше не будет\./);
});

test("the price of a mistake: the code begins by itself when its mistakes cost less than asking the model does", () => {
  assert.equal(chanceOfMistake(LOOK.shadow), 1 / 12);
  const [due] = say(LOOK, { mistake: { "lead-triage/judge": 0.1 } });
  assert.deepEqual([due!.type, due!.payload.chose, due!.payload.subject], ["task.step.switch_due", "on", { learned: { cell: "lead-triage", step: "judge", version: 2 } }]);
  assert.match(String(due!.payload.decidedBy), /a mistake costs \$0\.1 here and comes at most once in 12 answers, and the model takes \$0\.0200 for each/);
  assert.equal(say(LOOK, { mistake: { "lead-triage/judge": 5 } })[0]!.type, "task.human.decision_requested", "a dear mistake wants more proof than ten runs");
  assert.equal(say({ ...LOOK, shadow: { judged: 1000, matched: 1000 } }, { mistake: { "lead-triage/judge": 5 } })[0]!.type, "task.step.switch_due", "and a thousand are enough");
  assert.equal(say(LOOK, { mistake: { "another/step": 0.1 } })[0]!.type, "task.human.decision_requested");
  assert.equal(say({ ...LOOK, standing: { version: 2 } }, { mistake: { "lead-triage/judge": 0.1 } })[0]!.type, "task.human.decision_requested", "a model that costs nothing leaves nothing to win");
});

test("code from another machine: the owner hears whose it is, and no sum switches it on", () => {
  const [asked, ...rest] = say({ ...LOOK, version: { ...LOOK.version, given: "7b0873de6519acc4" }, shadow: { judged: 1000, matched: 1000 } }, { mistake: { "lead-triage/judge": 0.1 } });
  assert.deepEqual([asked!.type, rest.length], ["task.human.decision_requested", 0], "a trap does well in a thousand ordinary runs");
  assert.match(String(asked!.payload.detail), /written on another machine, 7b08-73de-6519-acc4\./);
});

test("an owner who has set the goal is not asked again when it is reached: that is what they have said", () => {
  const own = { goal: 95, sample: 10, own: true };
  const [due, ...rest] = say({ ...LOOK, goal: own });
  assert.deepEqual([due!.type, due!.payload.chose, rest.length], ["task.step.switch_due", "on", 0]);
  assert.equal(due!.payload.decidedBy, "the goal: 95% of the last 10 answers, and the code gave 10 of 10");
  const asked = (more: object, config = {}) => say({ ...LOOK, goal: own, ...more }, config)[0]!.type;
  assert.equal(asked({ shadow: { judged: 10, matched: 9 } }), "task.human.decision_requested");
  assert.equal(asked({ goal: { ...own, sample: 11 } }), "task.human.decision_requested", "a full sample, and no less");
  assert.equal(asked({ version: { ...LOOK.version, given: "7b0873de6519acc4" } }), "task.human.decision_requested", "somebody else's code");
  assert.equal(asked({}, { mistake: { "lead-triage/judge": 5 } }), "task.human.decision_requested", "a price that was named goes before the goal");
});

test("code that has lost what must not get lost does not begin by itself, and its owner hears of it", () => {
  const look = { ...LOOK, shadow: { judged: 100, matched: 99, lost: 1 }, goal: { goal: 95, sample: 100, own: true } };
  for (const config of [{}, { mistake: { "lead-triage/judge": 0.0001 } }]) assert.equal(say(look, config)[0]!.type, "task.human.decision_requested");
  assert.match(String(say(look)[0]!.payload.detail), /the goal is 95%\. 1 of the others must not get lost\.\n/);
  assert.match(String(say(look, { language: "ru" })[0]!.payload.detail), /цель 95%\. Потеряно из того, что терять нельзя: 1\.\n/);
});

test("answers of its exam that count for the goal are named, and nothing is counted twice", () => {
  const look = { ...LOOK, shadow: { judged: 10, matched: 9, exam: 4 }, goal: { goal: 90, sample: 10 } };
  const detail = String(say(look)[0]!.payload.detail);
  assert.match(detail, /^The code has given the model's answer 9 time\(s\) out of 10, and the goal is 90%\. 4 of these answers are from its exam\.\n/);
  assert.match(detail, /count on up to 17% wrong answers/, "two in twelve");
  assert.match(String(say(look, { language: "ru" })[0]!.payload.detail), /^Код дал тот же ответ, что и модель: 9 из 10, цель 90%\. Ответов с экзамена среди них: 4\.\n/);
  assert.equal(say({ ...look, goal: { ...look.goal, own: true } })[0]!.payload.decidedBy, "the goal: 90% of the last 10 answers, and the code gave 9 of 10, 4 of them at its exam");
});

test("told to go on learning, or counted anew for another reason, the same version is a question of its own", () => {
  const id = (since?: string) => (say({ ...LOOK, shadow: { ...LOOK.shadow, ...(since ? { since } : {}) } })[0]!.payload as { id: string }).id;
  assert.equal(id("2026-12-01T00:00:00.000Z"), "learned:lead-triage/judge:2:2026-12-01T00:00:00.000Z");
  assert.notEqual(id("2026-12-09T00:00:00.000Z"), id("2026-12-01T00:00:00.000Z"), "the inbox takes no answer twice for one id");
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
  /** the code of the step has answered beside the model so many times */
  const compared = (right: number, wrong = 0) => {
    for (let i = 0; i < right + wrong; i++) medium.journal.append({ runId: `r${i}`, cell: "thinker", step: "sort", executor: "shadow", ms: 1, outputHash: "h", status: "ok", learned: 2, shadowMatched: i >= wrong });
  };
  const goal = (learned: object) => writeFileSync(join(root, "out", "config", "cells", "thinker.json"), JSON.stringify({ learned }));
  const asked = () => medium.delivery.outputsSince("step-switch", 0).map((o) => (JSON.parse(o.body) as { metadata: Record<string, unknown> }).metadata["stemcell.type"]);
  return { hears, compared, goal, asked, pump: () => cell.pump(), learned: () => learnedOf(root, "thinker", "sort")!, close: () => (medium.budget.close(), rmSync(root, { recursive: true, force: true })) };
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

// Found on 2026-12-23 by running the whole loop on a live bot's answers: the message by which this worker tells itself to
// switch was one for now, and the engine delivers nobody's message to its own sender. So the price of a mistake had never
// switched anything on.
test("from the goal that the owner has set to code that answers, with nobody at the keyboard", async () => {
  const d = await desk();
  d.goal({ goal: 90, sample: 10 });
  d.compared(9, 1);
  assert.equal((await d.hears("task.ops.step_codifiable", { cell: "thinker", step: "sort" })).state, "trying");
  assert.deepEqual((await d.pump()).map((r) => r.status), ["ok"], "it has told itself, and hears it a moment later");
  assert.deepEqual((({ state, use, goal }) => [state, use, goal])(d.learned()), ["on", 2, { goal: 90, sample: 10 }]);
  assert.deepEqual(d.asked(), ["task.step.switch_due", "task.step.switched"], "and nobody was asked");
  d.close();
});

test("with the goal that came with the engine a person is asked, and a no is the end of it", async () => {
  const d = await desk();
  d.compared(50);
  await d.hears("task.ops.step_codifiable", { cell: "thinker", step: "sort" });
  assert.deepEqual([(await d.pump()).length, d.asked(), d.learned().state], [0, ["task.human.decision_requested"], "trying"]);
  d.close();
});
