// deliver — evidence, not a claim.
//
// The compose step is TOLD to write a file. This step checks that the file exists, is not a stub, and
// does not contradict what collect actually found. A brief that says "you have 3 meetings" when the
// calendar returned none is worse than no brief, because it will be believed.
//
// Plain .mjs on purpose: a cell's genome should not need a build step to be read or run. And note
// what is NOT imported here — layer 2. A cell says "a human must look" by returning a reason, the
// same way a worker in another language does.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MIN_BYTES = 80;

/** Pure, so the test needs no filesystem and no model. */
export function inspectBrief(text, collected) {
  const problems = [];
  if (text.trim().length < MIN_BYTES) problems.push("the brief is too short to be a brief");
  if (/\{\{[^}]+\}\}/.test(text)) problems.push("an unfilled template placeholder survived into the file");
  if (collected.counts.meetings === 0 && /\b([1-9]\d*)\s+(meeting|meetings|встреч)/i.test(text)) {
    problems.push("the brief claims meetings the calendar did not return");
  }
  if (collected.notCovered.length && !/not (in this brief|covered)|could not|unavailable/i.test(text)) {
    problems.push("something was unreadable and the brief does not say so");
  }
  return problems;
}

/** Where the brief lives. The prompt names the same path; layer 2 supplies cellOut. */
export const briefPath = (paths, date) => join(paths.cellOut, "briefs", `${date}.md`);

export default async (ctx) => {
  // The collected data arrives on the WIRE now, not from a sibling step: collecting became its own
  // cell on 2026-08-02 (two verbs, two cells). Everything else about this verifier is unchanged — it
  // still checks the file against what was actually found, because a brief that says "you have 3
  // meetings" when the calendar returned none is worse than no brief: it will be believed.
  const collected = ctx.input;
  const file = briefPath(ctx.paths, collected.date);
  if (!existsSync(file)) {
    return { output: { file, written: false }, needsHuman: `the brief was never written: ${file}` };
  }
  const problems = inspectBrief(readFileSync(file, "utf8"), collected);
  if (problems.length) {
    return { output: { file, problems }, needsHuman: `the brief is not trustworthy: ${problems.join("; ")}` };
  }
  return {
    output: {
      file,
      bytes: statSync(file).size,
      meetings: collected.counts.meetings,
      mail: collected.counts.mail,
      date: collected.date,
    },
    evidence: [file],
  };
};
