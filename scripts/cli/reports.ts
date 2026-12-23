// Questions about what already happened: `cost`, `time`, `trust`, `inbox`, `codes`. All of them read; only
// `trust` writes, and it is a person's act.
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Medium } from "@stem-cell/medium";
import { casesOf } from "../../cell/src/cases.js";
import { loadPolicy } from "../../cell/src/config.js";
import { readCodes } from "../../cell/src/diagnostics.js";
import { goalFor, standingOf } from "../../cell/src/lesson.js";
import { loadManifest } from "../../cell/src/manifest.js";
import { humanInbox } from "../../cell/src/projections.js";
import { renderTimings, runTimings, stepTimings } from "../../cell/src/timings.js";
import { renderVerdicts, stepVerdicts } from "../../cell/src/verdicts.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, cellNames, modelList, quarantine, rootOf } from "./context.js";
import { ended, startWorkers } from "./own-process.js";

export interface Decision {
  id: string;
  title: string;
  owner: string;
  dueAt: string;
  state: string;
  options: string[];
  /** what the person has to read before the answer means anything: the whole letter, for one */
  detail?: string;
  /** the option that needs words with it */
  wordsFor?: string;
  askedBy?: string;
}

/** The decisions still open, from the file human-inbox draws its page from. */
export function openDecisions(): Decision[] {
  const file = join(INSTANCE, "out", "cells", "human-inbox", "decisions.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Decision[]).filter((d) => d.state === "open") : [];
}

export function cost(m: Medium, args: Args): number {
  // The cheapening loop's report. The engine has always run shadow, canary and acceptance; this is
  // the part a person reads, and its whole discipline is in one word: `unknown`. A step that is
  // merely STABLE has not earned "codable" — stability is candidacy, a clean shadow window is
  // proof, and absence of evidence is never a verdict.
  // BOTH of these threw at runtime until 2026-08-19 — `cost` on policy.codability, `codes` on
  // opts.confirmAfter — because the scripts were the one layer nobody typechecked.
  const policy = loadPolicy(ROOT, INSTANCE);
  const standing = (cell: string, step: string) => standingOf({ orgRoot: ROOT, instanceRoot: INSTANCE, journal: m.journal, policy, quarantine }, cell, step);
  const verdicts = stepVerdicts(m.journal, policy, (cell) => goalFor(ROOT, INSTANCE, cell), standing);
  const held = quarantine.list();
  if (args.has("json")) {
    console.log(JSON.stringify({ verdicts, quarantined: held }, null, 2));
    return 0;
  }
  if (!verdicts.length) {
    console.log("no steps have run yet — there is nothing to judge, and saying so is the point");
    return 0;
  }
  console.log(renderVerdicts(verdicts));
  const ready = verdicts.filter((v) => v.call === "codable");
  console.log(
    `\n${ready.length} step(s) have EARNED crystallization${ready.length ? `: ${ready.map((v) => `${v.cell}/${v.step}`).join(", ")}` : ""}` +
      `\n${verdicts.filter((v) => v.call === "unknown").length} unknown — not a no, a "we have not looked enough"`,
  );
  const kept = verdicts
    .filter((v) => cellNames.includes(v.cell))
    .map((v) => ({ at: `${v.cell}/${v.step}`, n: casesOf(join(INSTANCE, "out", "cells", v.cell), v.step).length, step: loadManifest(join(rootOf(v.cell), "cell.toml")).steps.find((s) => s.name === v.step) }))
    .filter((k) => k.n > 0 && k.step);
  const drafts = kept.filter((k) => k.step!.module || k.step!.worker);
  if (drafts.length) {
    console.log(`\n🎭 a code draft can be tried on what the model has answered, for nothing:`);
    for (const { at, n } of drafts) console.log(`   stem-cell rehearse ${at} · ${n} case(s) kept`);
  }
  if (kept.length && (modelList().list?.names().length ?? 0) > 1) {
    console.log(`\n⚖️  a cheaper model can be tried on the same questions (this one costs money, one dollar at most):`);
    for (const { at, n } of kept) console.log(`   stem-cell measure ${at} · ${n} question(s) kept`);
  }
  if (held.length) {
    console.log(`\n🚧 de-optimized (running on the model until a person looks):`);
    for (const q of held) console.log(`   ${q.cell}/${q.step} · since ${q.since} · ${q.reason}`);
    console.log(`   clear one with: stem-cell trust <cell>/<step>`);
  }
  return 0;
}

export function time(m: Medium, args: Args): number {
  // The money report's twin. `cost` asks which step has EARNED crystallization; this asks where the
  // seconds go - and both are projections of the same journal, so neither can flatter us.
  const since = args.text("since");
  const cellFilter = args.text("cell");
  const f = { ...(cellFilter ? { cell: cellFilter } : {}), ...(since ? { since } : {}) };
  const steps = stepTimings(m.journal, f);
  const runs = runTimings(m.journal, f);
  if (args.has("json")) {
    console.log(JSON.stringify({ steps, runs: runs.slice(0, 20) }, null, 2));
    return 0;
  }
  console.log(renderTimings(steps, runs));
  return 0;
}

export function trust(_m: Medium, args: Args): number {
  // Clearing is a HUMAN act. The organism may stop trusting a compiled path on its own — that is
  // cheap and reversible — but deciding the code is right again means somebody looked.
  const target = args.names[0] ?? "";
  const [cell, step] = target.split("/");
  if (!cell || !step) throw new Error("stem-cell trust <cell>/<step> — e.g. trust task-intake/classify");
  if (quarantine.clear(cell, step)) console.log(`✅ ${cell}/${step} is trusted again — the compiled path runs on its next call`);
  else console.log(`nothing to clear: ${cell}/${step} was not de-optimized`);
  return 0;
}

const INBOX = "human-inbox";
/** So much of what is asked about stands in the list. A letter fits; a page of a report does not. */
const LINES = 30;

/** The button of the page, as a command. It goes through the queue like the button does, so both know the answer. */
async function answer(name: string, chose: string | undefined, words: string): Promise<number> {
  const d = openDecisions().find((x) => x.id === name || x.id.endsWith(`:${name}`));
  if (!d) throw new Error(`no question "${name}" is waiting. The list: stem-cell inbox`);
  if (!chose || !d.options.includes(chose)) throw new Error(`what is the answer? stem-cell inbox ${name} ${d.options.join(" | ")}`);
  if (chose === d.wordsFor && !words) throw new Error(`"${chose}" needs your words: stem-cell inbox ${name} ${chose} "…"`);
  const code = await ended(startWorkers([INBOX], ["run", INBOX, "--json", JSON.stringify({ decide: { id: d.id, chose, who: userInfo().username, text: words } })]));
  if (code || openDecisions().some((x) => x.id === d.id)) return 1;
  console.log(`✅ ${d.title} ${chose}`);
  return 0;
}

export async function inbox(m: Medium, args: Args): Promise<number> {
  const [name, chose, ...words] = args.names;
  if (name !== undefined) return answer(name, chose, words.join(" "));
  // TWO different things wait for a person, and this command used to show only the first:
  //   · a STUCK run — a cell could not finish, nobody is named, it closes itself when a later run works;
  //   · a DECISION — somebody must choose from named options, by a date, and it is one person's job.
  // Until today the terminal answered "nothing is waiting" while the page showed five decisions
  // (found 2026-08-19). The store belongs to human-inbox, so this reads the projection the page reads
  // — an artifact on disk — rather than reaching into another cell's business.
  const items = humanInbox(m.journal);
  const decisions = openDecisions();

  if (!items.length && !decisions.length) {
    console.log("nothing is waiting for a person");
    return 0;
  }
  for (const d of decisions) {
    const left = Date.parse(d.dueAt) - Date.now();
    const when = left > 0 ? `${Math.round(left / 3_600_000)}h left` : `${Math.round(-left / 3_600_000)}h OVERDUE`;
    const detail = (d.detail ?? "").trim().split("\n");
    const shown = [...detail.slice(0, LINES), ...(detail.length > LINES ? [`… and ${detail.length - LINES} lines more, on the page`] : [])].filter((l, i) => l || i);
    console.log(`✋ decision · ${d.id}\n   ${d.title}\n${shown.map((l) => `   │ ${l}\n`).join("")}   ${d.owner} · ${when} · choose: ${d.options.join(" | ")}${d.askedBy ? ` · asked by ${d.askedBy}` : ""}`);
  }
  if (decisions.length) console.log(`\nan answer: stem-cell inbox ${decisions[0]!.id} ${decisions[0]!.options[0]}`);
  for (const i of items) console.log(`🖐 stuck · ${i.cell} · ${i.step} · ${i.ts}\n   ${i.note ?? "(no reason recorded)"}`);
  return 0;
}

export function codes(m: Medium): number {
  const codes = readCodes(m.journal, { confirmAfter: loadPolicy(ROOT, INSTANCE).confirmAfter });
  if (!codes.length) console.log("no codes standing");
  for (const c of codes) console.log(`${c.state === "confirmed" ? "🔴" : "🟡"} ${c.code} · ${c.cell}/${c.step} ×${c.count} · ${c.freeze.note ?? ""}`);
  return 0;
}
