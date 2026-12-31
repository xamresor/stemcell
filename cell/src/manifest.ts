// The manifest — workflow-as-data, and in v3 also declarations-as-data.
//
// v2 kept the steps here and the declarations in TypeScript, which is how fourteen cells ended up
// carrying `probes:`, `needs:`, `serve:` and `backend:` in code. A declaration that can only be
// found by reading a program is a declaration nobody reads — not the landing gate, not the health
// check, not the client asking what this thing is allowed to touch. So everything a cell says about
// itself is in this file, and `scripts/lint-layers.ts` refuses a cell that has code anywhere else.
//
// Three things left the cell entirely and are not coming back:
//   · `backend` — a cell used to be able to swap in its own model (usually a free mock for tests).
//     Which model answers is the medium's business; a mock run swaps the medium's model port.
//   · `cycle` — a cell used to own a loop. Now everything starts from an envelope, and a tick is an
//     ordinary envelope, so a gateway cell is triggered rather than self-driving.
//   · `probes` as code — they are declarations: a binary on PATH, a file that exists, a config key
//     that is set. What declarations cannot express is `health.module`, and it must stay offline.
import { readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";

import type { CompareSpec } from "./compare.js";
import { NOT_WORKERS } from "./projections.js";
import { ANYBODY, MODEL_TOOLS } from "@stem-cell/medium";
export type ExecutorKind = "ai" | "code" | "replay" | "shadow" | "maintain" | "observe" | "tool";

/**
 * Housekeeping the MEDIUM owns and a cell only schedules.
 *
 * v2's spool-janitor is the cell that forced this. It ticked, computed a cutoff from a retention knob,
 * and called the delivery port's prune — and it needed a TypeScript module to do it. As first forged it
 * opened bus.sqlite and ran its own DELETE, which is a cell reimplementing the delivery contract from
 * the outside; the fix moved the SQL onto the port and left the cell holding one line of glue.
 *
 * v3's rule says that glue is machinery: "if a cell seems to need code, that code belongs in layer 2".
 * So the action is named here, from a closed catalogue the gate can check, and what stays the cell's own
 * is the only part that is a decision — what "old" means. spool-janitor is now a manifest and nothing
 * else, which is the strongest form the claim can take.
 *
 * `code.keep` and `code.switch` (2026-12-23) are the only two ways to touch the code that this machine has learned
 * (learned.ts). The first one holds the exam, so a worker cannot keep code that has not passed it.
 */
export const MAINTENANCE_ACTIONS = ["delivery.prune", "code.keep", "code.switch"] as const;
export type MaintenanceAction = (typeof MAINTENANCE_ACTIONS)[number];

/** Which medium ports a cell requires. The runtime binds them; the cell constructs nothing. */
export const MEDIUM_PORTS = ["delivery", "journal", "budget", "clock", "model", "tools"] as const;
export type MediumPort = (typeof MEDIUM_PORTS)[number];

export interface StepDef {
  name: string;
  executor: ExecutorKind;
  /**
   * prompt template for the AI path (ai | shadow | replay-miss); interpolates {{input.x}}, {{state.step}}, {{config.x}}, {{paths.x}}.
   * A code step may keep its prompt: the model is asked when the step says `askModel`, in a canary run, and while the
   * step is de-optimized.
   */
  prompt?: string;
  /** module path relative to the cell root, default-exporting (ctx) => StepResult — the code path */
  module?: string;
  /** an out-of-process implementation in any language: "python3 steps/collect.py".
   *  Exclusive with `module`. A worker receives DATA and returns DATA; it gets no ports. */
  worker?: string;
  /** file artifacts the step MUST leave behind. This is where an outcome is decided (invariant 4). */
  evidence?: string[];
  /** crystallized steps only: a deterministic command that must still pass. Costs nothing, needs no
   *  model, and catches the drift a canary finds only by luck — the world changed and the code is
   *  now simply wrong. Prior art demotes on acceptance regression the same way (arXiv 2607.07052). */
  acceptance?: string;
  /** run the acceptance check on roughly one run in N (default 20) */
  acceptance_every?: number;
  /** crystallized steps only: fraction of runs that ALSO ask the model and compare (0 < r ≤ 1) */
  canary?: number;
  /**
   * model steps only: the read tools this step's model may use (Read, Glob, Grep — MODEL_TOOLS).
   *
   * Absent = none, and that is the default on purpose (2026-12-17): the model answers from its prompt and
   * touches nothing. A step that must look into a codebase says so here, where a reviewer sees it — the
   * same reason effects are declared. Nothing that writes, runs a command or reaches the network can be
   * asked for: what a model step produces is its answer, and code steps act on it after checking it.
   */
  tools?: string[];
  /**
   * model steps only: the folder the files in the model's ANSWER are written to, as a template —
   * `files_to = "{{paths.cellOut}}/{{input.id}}"`. The model has no write tool; it returns
   * `=== file: name ===` … `=== end ===` blocks and layer 2 writes them, refusing any path that leaves
   * this folder and any folder outside the cell's own output (cell/src/files.ts).
   */
  files_to?: string;
  /**
   * model steps only: tools of outside services the model may call, each by its full name —
   * `mcp_tools = ["mcp__atlassian__getJiraIssue"]`. How to reach the service is NOT here: it is the
   * deployment's file `out/config/mcp/<cell>.json`. No file, no service — the step runs without it.
   */
  mcp_tools?: string[];
  /**
   * With `tools`: folders the model may read besides the cell's own, as templates —
   * `read_dirs = ["{{config.territory}}"]`. Everything else on the disk is out of its reach.
   */
  read_dirs?: string[];
  /**
   * steps that ask the model: which fields of the answer ARE the decision (cell/src/compare.ts). With it a code path,
   * or another model, is compared with the model's answer field by field, and wording may differ. Without it, by hash,
   * and a model step that returns free text then never matches.
   */
  compare?: CompareSpec;
  /**
   * steps that ask the model: how many of its newest answers to keep, with their questions, so that a code path can be
   * tried on them for nothing (`stem-cell rehearse`, cell/src/cases.ts), and another model too (`stem-cell measure`).
   * Two hundred unless this says another number, and 0 switches it off. None is kept longer than 30 days.
   */
  cases?: number;
  /**
   * steps that ask the model: how many minutes one answer may take. Without it the step has what every call has: three to
   * ten minutes, by the way to the model, or STEM_CELL_MODEL_TIMEOUT_MS. A machine that gives more keeps its own number.
   *
   * MEASURED 2026-12-24: a model that writes the code of a step thinks for more than five minutes, and with three it had
   * never once come to the end.
   */
  max_minutes?: number;
  /** executor "maintain" only: which piece of the medium's housekeeping this step schedules */
  action?: MaintenanceAction;
  /** executor "observe" only: which projection of the organism this step asks for (see observe.ts) */
  view?: string;
  /**
   * executor "tool" only: one call to an outside service (2026-12-23). The way there and the key are the machine's
   * (`out/config/connections.json`, medium/src/connections.ts), and its owner says which worker may call what. So no
   * worker brings a way to the post of its own, and none of them sees a key.
   *
   * Both may be a template, `server = "{{config.server}}"`. The manifest then no longer says what is called, so the
   * owner's list has to name this worker.
   */
  server?: string;
  tool?: string;
  /**
   * What the tool is given, as a table with templates in its texts. A text that is one whole template keeps what it
   * leads to: `urgent = "{{input.urgent}}"` stays true or false. `args = "{{state.letter}}"` hands on a whole object.
   *
   * An "observe" or "maintain" step about one step of one worker says in the same way which one it is:
   * `args = { cell = "{{input.cell}}", step = "{{input.step}}" }`.
   */
  args?: string | Record<string, unknown>;
  /**
   * ai steps only: this prompt may see the SHAPE of earlier state, never its content.
   *
   * `docs/LAYERS.md` R7 — the forge reads schemas, field names, types and counts, never rows, mail bodies
   * or names. Declaring it here rather than being careful inside a step is the whole point: the redaction
   * happens in layer 2 at the moment the prompt is built, and the run records how many values were dropped,
   * so "the filter ran" is checkable instead of promised.
   *
   * **This must be on before forging on a client's machine is switched on at all.**
   */
  shape_only?: boolean;
  /** exact strings a person approved for this step, when a real value is genuinely needed (R7) */
  approved_values?: string[];
  /** delivery.prune only: how much settled history to keep. `config.retentionDays` overrides it, so a
   *  target that keeps three months of spool says so in its own config rather than editing a cartridge. */
  retention_days?: number;
  /**
   * Keep this step's output on disk as part of the run's evidence.
   *
   * A DECLARATION, because the alternative was a line every author had to remember. `lead-triage` learned
   * it the expensive way (2026-08-19): when it kept nothing it emitted nothing, and its reasoning vanished
   * with the envelope that was never sent — exactly the run a person wants to inspect. It now writes the
   * file itself, which works and is the wrong place for it: what a step concluded is the engine's business,
   * not a cartridge's.
   *
   * `record = "output"` writes `<cellOut>/records/<step>/<runId>.json` and adds it to the run's evidence,
   * so it is on disk whether or not anything was emitted, and it is the corpus every later stability and
   * codability number is computed from.
   */
  record?: "output";
  /**
   * Run this step only when there is something for it to do.
   *
   * A DECLARATION, not a habit. Before it existed, "do not pay a model to judge an empty page" was a line
   * every cell author had to remember to write — and the day one forgot, the bill arrived quietly and the
   * organism looked busy. Now the engine simply does not call the step, so the cost is not avoided, it is
   * unreachable.
   *
   * The grammar is deliberately tiny, because a condition language is a program and a program in a
   * manifest is the plumbing coming back: `<path> <op> <number>`, where `<path>` reads `input.*`,
   * `state.<step>.*` or `config.*`, and `<op>` is one of `> >= < <= == !=`. A path that ends at an array
   * or a string compares its LENGTH, which is the question that is actually asked ("is there anything
   * here"). A path that resolves to nothing is 0 — absent and empty are the same answer to that question.
   *
   * A skipped step is recorded as skipped with its reason (never as ok), the steps after it still run, and
   * a cell whose last step was skipped emits nothing unless it said otherwise.
   */
  when?: string;
  /**
   * code and tool steps only: this step acts outside, and doing it twice is worse than asking a person.
   *
   * Everything else here is retried freely, because writing the same file again changes nothing. A letter is not like
   * that: a process killed between the sending and the settling left a message that the next one sent again (measured
   * 2026-12-23). `once = true` marks the action before it starts and keeps its answer. A retry then uses the answer. A
   * mark without an answer means the process died in the middle, and that goes to a person.
   *
   * A step that THROWS says "it did not happen", and is tried again. A worker that ends without its answer line, or
   * runs out of time, says nothing, and a person is asked.
   *
   * A list names the message types it holds for: a gateway may send on one type and only look on another.
   *
   * A tool step has to say it, true or false: nothing about a call shows whether it only looks.
   */
  once?: boolean | string[];
}

export interface BudgetDecl {
  /** what one run may take, all its model steps together */
  max_usd_per_run?: number;
}

/** A cell's own trouble code. Domain namespace is P1-*; the S0- spine is the runtime's and must not be shadowed. */
export interface DomainCode {
  code: string;
  when?: string;
}

/**
 * A console surface. The console builds its nav from these, so plugging a cell in adds a tab.
 *
 * There is no port here, and that is the point. A port is a fact about a MACHINE — like `kbRoot` or
 * `dataDir` — and it used to sit in the manifest, which is signed and pinned: a target whose 8899 was
 * already taken had no legal way to say so. Worse, the nav was projected from these numbers, so moving a
 * port produced a tab pointing at a dead one (v2 ran that way for a week).
 *
 * Now the organism has ONE front door on one port, and a cell is mounted at `/cell/<name>/`. The nav is a
 * projection of what the console actually mounted, so a tab cannot point at a page nobody serves.
 */
export interface UiDecl {
  tab: string;
  group?: string;
  icon?: string;
  order?: number;
}

/** What a declared route does when it is hit. Four kinds, and no fifth without a reason. */
export const SERVE_KINDS = ["artifact", "static", "render", "invoke", "emit"] as const;
export type ServeKind = (typeof SERVE_KINDS)[number];

/**
 * One route. In v2 a serve cell handed layer 2 a `handler(req, res)`, so six cells carried a small
 * web server each: URL parsing, content types, a traversal guard written three different ways, an SSE
 * fan-out copied twice. None of that is about what the cell does.
 *
 * So a route is data, and four kinds cover all six of those handlers:
 *   · `artifact` — send a file the genome already wrote. The snapshot is the run; a GET is a read.
 *   · `static`   — send from a directory tree (a generated map, assets). Prefix match, no listing.
 *   · `render`   — run the workflow, then send the file. Fresh per request, and it costs what a run
 *                  costs, so the workflow may not ask a model: such a page is an `artifact` (2026-12-23).
 *   · `invoke`   — a POST becomes an envelope. Not a second way in: it goes through `offer` and the
 *                  queue like anything else (LAYERS R1), and its body is untrusted DATA (invariant 10).
 *   · `emit`     — a POST puts an envelope this cell PRODUCES on the wire.
 *
 * The last two look alike and are not. `invoke` enters this cell: the type must be consumed, and the
 * workflow runs with a record, a budget and a verdict. `emit` is a page letting a PERSON send — the
 * escalation inbox's reply box is the case that forced it. The person is not entering a cell, they are
 * putting a message on the wire, and the contact rule delivers it to whoever declares the type. It is
 * journalled and it appears in the output feed, so it is not a private channel; it simply has no run,
 * because nothing ran.
 */
export interface ServeRoute {
  /** exact path for artifact/render/invoke; a prefix ending in "/" for static */
  path: string;
  kind: ServeKind;
  /** artifact | render: the file to send, relative to cellOut. Interpolates {{config.x}}, {{paths.x}}. */
  file?: string;
  /** static: the directory to send from. Interpolates the same way. */
  dir?: string;
  /** override the content type guessed from the extension */
  content_type?: string;
  /**
   * `render` only: serve the file without running if it is younger than this.
   *
   * A page that polls itself turned every poll into a run — the office asks for its roster every five
   * seconds, which was 720 runs an hour, 720 run-record files a day, and 1440 journal events for a page
   * nobody was necessarily reading. A reload is a READ; only a stale artifact is work.
   *
   * The rule, so a cell author can reason about it: this applies ONLY when the request carries no query
   * string. `/roster.json` and `/` are answerable from a recent file; `/search?q=…` is a different
   * question every time and always runs.
   */
  max_age_ms?: number;
  /** invoke: the type to build, from consumes[]. emit: from produces[]. Either way a route cannot
   *  invent a wire — the manifests are the only place a type may come from (LAYERS R3). */
  type?: string;
}

/**
 * The HTTP window, declared.
 *
 * `serve` is deliberately NOT a medium port and not in `needs`: the server is layer-2 machinery, not
 * something the client provides. The presence of this table is the declaration.
 *
 * A cell says that it HAS a window and what its routes are. It does not say where the socket is: the
 * organism has one front door, on one port, and every cell with this block is mounted under
 * `/cell/<name>/`. One number for the whole instance, in the environment where a machine's facts belong —
 * and when cells become separate processes the same door will proxy to unix sockets instead, with nothing
 * in any manifest needing to change, because no manifest ever mentioned a port.
 *
 * The door listens on 127.0.0.1 and nowhere else. Reachable from another machine is a reverse proxy the
 * deployment owns, not a flag here.
 */
export interface ServeDecl {
  routes: ServeRoute[];
  /** layer 2 owns GET /events: every new journal event, as it happens */
  sse?: boolean;
  /** run the workflow once on boot — one honest run, so the artifacts exist before the first request */
  snapshot?: boolean;
  /** re-run the workflow every N seconds while serving (absent = only on boot) */
  watch_seconds?: number;
}

/** A step cannot ask for more: after half an hour a message counts as stuck, and another copy takes it (liveness.ts). */
const MOST_MINUTES = 25;

/** Paths layer 2 answers itself. A cell may not redeclare them — the collision would be silent. */
export const RESERVED_SERVE_PATHS = ["/events", "/_health"] as const;

/**
 * How a cell says "I would work here" without being run. The landing gate polls every cell before
 * switching a release, so everything here must be cheap and offline: a probe that costs money or
 * reaches the network makes deployment expensive and flaky.
 *
 * `paths`, `writable` and `commands` interpolate `{{config.x}}` — which is what v2 needed real code
 * for ("does credentials.json exist inside the directory named in config").
 */
export interface HealthDecl {
  /** ENV KEY NAMES that must be defined. Names only — a value here would be a secret in a manifest. */
  env?: string[];
  /** config keys that must be present and non-empty */
  config?: string[];
  /** how a person is asked for one of the two above, or for one of its effects, when this worker is switched on: name → plain words */
  ask?: Record<string, string>;
  /** paths relative to the cell root that must exist */
  paths?: string[];
  /** paths relative to the cell root that must be writable */
  writable?: string[];
  /** binaries that must be on PATH — a worker's runtime, usually */
  commands?: string[];
  /** inbox depth above which the cell counts as unhealthy; defaults to queue_limit */
  max_backlog?: number;
  /** the escape hatch: a module default-exporting () => {ok, detail}. Must stay offline. */
  module?: string;
}

/** One place outside that this cell looks at all the time (watch.ts). A cell with this table stays in memory. */
export interface WatchDecl {
  /** a module that looks once: `export default (ctx: WatchContext) => Promise<Look>` */
  module: string;
  /** the shortest time between two looks that found nothing. Default 1, for a place that itself holds the line */
  every_seconds?: number;
}

export interface CellManifest {
  name: string;
  domain: string;
  /**
   * The chain this cell belongs to: cells that do one thing together give the same name here, and the pages show them
   * together (chains.ts). Left out by a cell that works alone or serves everybody. For people only: nothing is routed,
   * chosen or limited by it.
   */
  workflow?: string | undefined;
  /** ABI compatibility of THIS cell. Named for its owner: the manifest is a public artefact carried
   *  by third-party cartridges, and a bare `contract_version` does not say whose contract it is. */
  cell_contract_version: number;
  cell_version?: string;
  consumes: string[];
  produces: string[];
  concurrency: number;
  queue_limit?: number;
  max_runs_per_hour?: number;
  budget?: BudgetDecl;
  /** which medium ports the runtime must bind for this cell */
  needs: MediumPort[];
  /** external-effect classes this cell needs; default = none = pure (invariant 10) */
  effects: EffectClass[];
  /**
   * "carry" = this cell reads only its message, or reports the label of whatever else it reads, so what it
   * emits may keep the label of the run. Needs the deployment's word too (`trust_carry` in organism.json).
   * Without both, everything the cell emits is low.
   */
  trust?: "carry";
  codes: DomainCode[];
  ui?: UiDecl;
  health?: HealthDecl;
  /** an HTTP window on 127.0.0.1, as routes rather than as a handler */
  serve?: ServeDecl;
  watch?: WatchDecl;
  steps: StepDef[];
}

const EXECUTORS: ExecutorKind[] = ["ai", "code", "replay", "shadow", "maintain", "observe", "tool"];

/**
 * The projections an observer cell may ask for — the SINGLE definition. It lives here rather than in
 * observe.ts so the validator has no dependency on the thing it validates, and so the catalogue sits
 * in the one file a cell author reads; `observe.ts` imports it and switches on it.
 *
 * **It stays closed on purpose**, unlike the thresholds that moved out to `Policy` on 2026-08-02. The
 * two look alike and are not. A threshold is an opinion about somebody else's business, and layer 2
 * holding one decides for every deployment there will ever be. This list is a statement of what layer
 * 2 has actually IMPLEMENTED — computing a view is code — so a view nobody wrote cannot be summoned by
 * configuring it. Open, it would mean a cell naming a view that does not exist and finding out
 * mid-run, which is the opposite of default-deny (invariant 10). Adding a view is adding a function,
 * and then one line here.
 *
 * There were two hand-kept copies of this array until 2026-08-02, one here and one in observe.ts. Two
 * copies of a closed list is a list one edit away from not being closed.
 */
export const OBSERVATION_VIEWS = ["inbox", "organism", "codes", "cell", "leads", "runs", "learned", "lesson", "report"] as const;
/** Views and actions about ONE step of one worker, which `args` has to name. */
export const ABOUT_A_STEP: readonly string[] = ["learned", "lesson", "code.keep", "code.switch"];
/** Views that show what is in other workers' letters: only for a worker that may take it out of here. */
/** executors whose run may call the model, and therefore may spend money */
const AI_BACKED: ExecutorKind[] = ["ai", "replay", "shadow"];

/** May a run of this step call the model? A code step that kept its prompt may: for a canary, or when it is not sure. */
export const asksModel = (s: StepDef): boolean => AI_BACKED.includes(s.executor) || (s.executor === "code" && s.prompt !== undefined);

/** Is this step an outside action that must not be repeated, for a message of this type? */
export const actsOnce = (s: StepDef, type: string): boolean => s.once === true || (Array.isArray(s.once) && s.once.includes(type));

/**
 * The effect catalog. Everything beyond a cell's own out/ and the wire is an effect class, DENIED by
 * default: the manifest declares, the deployment allowlist grants, the boot gate refuses to unpack
 * on any shortfall.
 */
export const EFFECT_CLASSES = [
  "jira.write",
  "external.send",
  "external.publish",
  "vcs.push",
  "territory.write",
  "territory.delete",
  "corpus.egress",
  "payment",
  "provision.install",
] as const;
export type EffectClass = (typeof EFFECT_CLASSES)[number];

/** What a permission means to somebody who has not read the engine. */
export const EFFECT_MEANS: Record<EffectClass, string> = {
  "jira.write": "write into Jira",
  "external.send": "send letters and messages to other people",
  "external.publish": "publish something where others see it",
  "vcs.push": "push code to a repository",
  "territory.write": "write files in a folder of yours",
  "territory.delete": "delete files in a folder of yours",
  "corpus.egress": "hand the texts it reads to the model you chose; with a model on another company's servers they leave this machine",
  payment: "pay",
  "provision.install": "install programs",
};

/** `input.fresh > 0` → the parts, or undefined when the grammar is not met. */
export function parseWhen(expr: string): { path: string; op: string; value: number } | undefined {
  const m = /^\s*([A-Za-z_][\w.]*)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?)\s*$/.exec(expr);
  if (!m) return undefined;
  return { path: m[1]!, op: m[2]!, value: Number(m[3]) };
}

/** A call to an outside service: what is called, and whether it does something there. */
function toolProblems(s: StepDef, m: Partial<CellManifest>): string[] {
  const no = (why: string): string => `steps.${s.name}: ${why}`;
  const errs: string[] = [];
  for (const key of ["server", "tool"] as const) if (typeof s[key] !== "string" || !s[key].trim()) errs.push(no(`a tool step needs a ${key}: server = "calendar", tool = "create_event"`));
  const isTable = typeof s.args === "string" ? /^\{\{[^{}]+\}\}$/.test(s.args) : typeof s.args === "object" && !Array.isArray(s.args);
  if (s.args !== undefined && !isTable) errs.push(no('args must be a table, or one template that leads to an object: args = "{{state.letter}}"'));
  for (const forbidden of ["prompt", "module", "worker"] as const) if (s[forbidden] !== undefined) errs.push(no(`a tool step has no ${forbidden} — it is one call, and the service does the rest`));
  if (!(m.needs ?? []).includes("tools")) errs.push(no('a tool step needs "tools" in needs[] — the runtime binds what you declare'));
  if (s.once === undefined) errs.push(no("once must be said here. once = true: it does something out there, and must not do it twice. once = false: it only looks"));
  else if (s.once !== false && !(m.effects ?? []).length) errs.push(no("it does something out there (once), so effects[] must say what kind of thing"));
  return errs;
}

/** A step about one step of another worker: it has to say which, and what it may see or change is an effect. */
function aboutProblems(s: StepDef, m: Partial<CellManifest>): string[] {
  const no = (why: string): string => `steps.${s.name}: ${why}`;
  const what = s.view ?? s.action ?? "";
  if (what === "report") return s.args === undefined || (typeof s.args === "object" && Object.keys(s.args).join() === "since") ? [] : [no('report takes one thing: args = { since = "<ISO time>" }, and without it tells of the last seven days')];
  if (!ABOUT_A_STEP.includes(what)) return s.args !== undefined ? [no(`args belongs to executor "tool", and to ${ABOUT_A_STEP.join(", ")}`)] : [];
  const errs: string[] = [];
  const args = typeof s.args === "object" && !Array.isArray(s.args) ? s.args : {};
  if (!args.cell || !args.step) errs.push(no(`${what} is about one step of one worker: args = { cell = "{{input.cell}}", step = "{{input.step}}" }`));
  if (what === "lesson" && !(m.effects ?? []).includes("corpus.egress")) errs.push(no(`${what} shows other workers' letters, so effects[] must have "corpus.egress"`));
  if (s.action !== undefined && !(m.effects ?? []).includes("territory.write")) errs.push(no(`${what} changes the code that runs here, so effects[] must have "territory.write"`));
  return errs;
}

/** What is wrong with one step, on its own terms. Rules about steps TOGETHER live in `validateManifest`. */
function stepProblems(s: StepDef, m: Partial<CellManifest>): string[] {
  const errs: string[] = [];
  if (!EXECUTORS.includes(s.executor)) errs.push(`steps.${s.name}: executor must be one of ${EXECUTORS.join("|")}`);
  if ((s.executor === "code" || s.executor === "shadow") && !s.module && !s.worker) {
    errs.push(`steps.${s.name}: executor "${s.executor}" requires a module (in-process) or a worker (out-of-process)`);
  }
  if (s.module && s.worker) {
    errs.push(`steps.${s.name}: module and worker are exclusive — in-process OR out-of-process, not both`);
  }
  if (s.worker !== undefined && (typeof s.worker !== "string" || !s.worker.trim())) {
    errs.push(`steps.${s.name}: worker must be a non-empty command line`);
  }
  if (s.executor === "maintain") {
    if (!s.action || !MAINTENANCE_ACTIONS.includes(s.action)) {
      errs.push(`steps.${s.name}: executor "maintain" needs an action from the catalogue (${MAINTENANCE_ACTIONS.join(", ")}) — a housekeeping step cannot invent an operation`);
    }
    for (const forbidden of ["prompt", "module", "worker"] as const) {
      if (s[forbidden]) errs.push(`steps.${s.name}: a maintain step has no ${forbidden} — the operation belongs to the medium, and only the policy is declared here`);
    }
    if (s.action === "delivery.prune") {
      if (typeof s.retention_days !== "number" || !(s.retention_days > 0))
        errs.push(`steps.${s.name}: delivery.prune needs retention_days > 0 — "forget everything" is not a default anyone should get by omission`);
      for (const port of ["delivery", "clock"] as const) {
        if (!(m.needs ?? []).includes(port)) errs.push(`steps.${s.name}: delivery.prune needs "${port}" in needs[] — the runtime binds what you declare`);
      }
    }
  } else if (s.action !== undefined || s.retention_days !== undefined) {
    errs.push(`steps.${s.name}: action/retention_days belong to executor "maintain" — this one is "${s.executor}"`);
  }
  if (s.shape_only !== undefined || s.approved_values !== undefined) {
    if (!AI_BACKED.includes(s.executor))
      errs.push(`steps.${s.name}: shape_only/approved_values describe what a PROMPT may see — this step is "${s.executor}" and has no prompt`);
    if (s.approved_values !== undefined && (!Array.isArray(s.approved_values) || s.approved_values.some((v) => typeof v !== "string")))
      errs.push(`steps.${s.name}: approved_values must be an array of exact strings a person approved`);
    if (s.approved_values?.length && !s.shape_only)
      errs.push(`steps.${s.name}: approved_values only means something under shape_only — without it, everything is already visible`);
  }
  if (s.executor === "observe") {
    if (!s.view || !(OBSERVATION_VIEWS as readonly string[]).includes(s.view)) {
      errs.push(`steps.${s.name}: executor "observe" needs a view from the catalogue (${OBSERVATION_VIEWS.join(", ")}) — an observer reads projections, not files`);
    }
    for (const forbidden of ["prompt", "module", "worker"] as const) {
      if (s[forbidden]) errs.push(`steps.${s.name}: an observe step has no ${forbidden} — the projection is layer 2's, the drawing is the next step's`);
    }
    if (!(m.needs ?? []).includes("journal")) errs.push(`steps.${s.name}: an observer needs "journal" in needs[] — that is where every projection is computed from`);
  } else if (s.view !== undefined) {
    errs.push(`steps.${s.name}: view belongs to executor "observe" — this one is "${s.executor}"`);
  }
  if (s.executor === "tool") errs.push(...toolProblems(s, m));
  else {
    errs.push(...aboutProblems(s, m));
    for (const key of ["server", "tool"] as const) if (s[key] !== undefined) errs.push(`steps.${s.name}: ${key} belongs to executor "tool" — this one is "${s.executor}"`);
  }
  if (s.tools !== undefined) {
    if (!AI_BACKED.includes(s.executor) && !(s.canary ?? 0)) errs.push(`steps.${s.name}: tools are what a MODEL may use — this step is "${s.executor}" and calls no model`);
    const bad = Array.isArray(s.tools) ? s.tools.filter((t) => !(MODEL_TOOLS as readonly string[]).includes(t)) : ["(not a list)"];
    if (bad.length) errs.push(`steps.${s.name}: tools may only be ${MODEL_TOOLS.join(", ")} — not ${bad.join(", ")}. A model step reads; writing and running belong to code steps`);
  }
  if (s.files_to !== undefined) {
    if (s.executor !== "ai") errs.push(`steps.${s.name}: files_to says where a MODEL's answer files go — this step is "${s.executor}"`);
    if (typeof s.files_to !== "string" || !s.files_to.trim()) errs.push(`steps.${s.name}: files_to must be a folder`);
  }
  if (s.mcp_tools !== undefined) {
    if (s.executor !== "ai") errs.push(`steps.${s.name}: mcp_tools are what a MODEL may call — this step is "${s.executor}"`);
    const bad = Array.isArray(s.mcp_tools) ? s.mcp_tools.filter((t) => typeof t !== "string" || !/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/.test(t)) : ["(not a list)"];
    if (bad.length) errs.push(`steps.${s.name}: mcp_tools must be full tool names like mcp__server__tool, one by one — not ${bad.join(", ")}. A whole server cannot be allowed`);
  }
  if (s.read_dirs !== undefined) {
    if (!s.tools?.length) errs.push(`steps.${s.name}: read_dirs widens what the read tools see — this step declares no tools`);
    if (!Array.isArray(s.read_dirs) || s.read_dirs.some((d) => typeof d !== "string" || !d)) errs.push(`steps.${s.name}: read_dirs must be a list of paths`);
  }
  if (AI_BACKED.includes(s.executor) && !s.prompt) {
    errs.push(`steps.${s.name}: executor "${s.executor}" requires a prompt`);
  }
  if (s.acceptance !== undefined) {
    if (s.executor !== "code") errs.push(`steps.${s.name}: acceptance is for crystallized (code) steps — this one is "${s.executor}"`);
    if (typeof s.acceptance !== "string" || !s.acceptance.trim()) errs.push(`steps.${s.name}: acceptance must be a non-empty command`);
    if (s.acceptance_every !== undefined && (typeof s.acceptance_every !== "number" || s.acceptance_every < 1))
      errs.push(`steps.${s.name}: acceptance_every must be >= 1`);
  }
  if (s.compare !== undefined) {
    const c = s.compare as Partial<CompareSpec>;
    if (!asksModel(s)) errs.push(`steps.${s.name}: compare says how two answers to the same question are judged — this step asks no model, so there is only one`);
    if (c.format !== "jsonl" && c.format !== "json") errs.push(`steps.${s.name}: compare.format must be "jsonl" or "json"`);
    if (!Array.isArray(c.equal) || c.equal.length === 0 || c.equal.some((f) => typeof f !== "string" || !f))
      errs.push(`steps.${s.name}: compare.equal must name at least one field — a comparison of nothing agrees with everything`);
    if (c.key !== undefined && (typeof c.key !== "string" || !c.key)) errs.push(`steps.${s.name}: compare.key must be a field name`);
    if (c.dear !== undefined && !(Array.isArray(c.dear) && c.dear.length > 0 && c.dear.every((v) => ["string", "number", "boolean"].includes(typeof v))))
      errs.push(`steps.${s.name}: compare.dear must be a list of answers that must not get lost, for example ["keep"]`);
  }
  if (s.cases !== undefined) {
    if (!asksModel(s)) errs.push(`steps.${s.name}: cases are the model's answers — this step asks no model`);
    if (!Number.isInteger(s.cases) || s.cases < 0) errs.push(`steps.${s.name}: cases must be a whole number, 0 for none`);
  }
  if (s.max_minutes !== undefined) {
    if (!asksModel(s)) errs.push(`steps.${s.name}: max_minutes is the time for a model's answer — this step asks no model`);
    if (!Number.isInteger(s.max_minutes) || s.max_minutes < 1 || s.max_minutes > MOST_MINUTES) errs.push(`steps.${s.name}: max_minutes must be a whole number from 1 to ${MOST_MINUTES}`);
  }
  if (s.once !== undefined) {
    if (s.executor !== "code" && s.executor !== "tool") errs.push(`steps.${s.name}: once is for a code step or a tool step that acts outside — this one is "${s.executor}"`);
    if (typeof s.once !== "boolean" && !(Array.isArray(s.once) && s.once.length > 0 && s.once.every((t) => typeof t === "string")))
      errs.push(`steps.${s.name}: once must be true or a list of message types (false: it only looks)`);
    for (const t of Array.isArray(s.once) ? s.once : []) {
      if (!(m.consumes ?? []).includes(t)) errs.push(`steps.${s.name}: once names "${t}", which this cell does not consume`);
    }
    if (s.prompt !== undefined) errs.push(`steps.${s.name}: once and a prompt do not go together — a model cannot act outside, nor check an action by describing it`);
  }
  if (s.canary !== undefined) {
    if (s.executor !== "code") errs.push(`steps.${s.name}: canary is for crystallized (code) steps — this one is "${s.executor}"`);
    if (typeof s.canary !== "number" || !(s.canary > 0) || s.canary > 1) errs.push(`steps.${s.name}: canary must be a fraction in (0, 1]`);
    if (!s.prompt) errs.push(`steps.${s.name}: canary needs the step's prompt — there is nothing to compare the code path against`);
  }
  return errs;
}

function healthProblems(h: HealthDecl, effects: string[]): string[] {
  const errs: string[] = [];
  if (typeof h !== "object" || Array.isArray(h)) {
    errs.push("health: must be a table");
  } else {
    for (const k of ["env", "config", "paths", "writable", "commands"] as const) {
      const v = h[k];
      if (v !== undefined && (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !s)))
        errs.push(`health.${k}: must be an array of non-empty strings`);
    }
    if (h.max_backlog !== undefined && (typeof h.max_backlog !== "number" || h.max_backlog < 0))
      errs.push("health.max_backlog: must be a non-negative number");
    if (h.module !== undefined && (typeof h.module !== "string" || !h.module))
      errs.push("health.module: must be a non-empty path relative to the cell root");
    for (const key of h.env ?? []) {
      // A secret's NAME is fine here; a secret's value would be a leak in a public artefact.
      if (key.includes("=")) errs.push(`health.env.${key}: names only — a value in a manifest is a leaked secret`);
    }
    for (const [key, words] of Object.entries(h.ask ?? {})) {
      if (![...(h.env ?? []), ...(h.config ?? []), ...effects].includes(key)) errs.push(`health.ask.${key}: neither in health.env, nor in health.config, nor one of its effects, so nobody would be asked`);
      if (typeof words !== "string" || !words.trim()) errs.push(`health.ask.${key}: must be a question in words`);
    }
  }
  return errs;
}

function watchProblems(w: WatchDecl, m: Partial<CellManifest>): string[] {
  if (typeof w !== "object" || Array.isArray(w)) return ["watch: must be a table"];
  const errs: string[] = [];
  if (typeof w.module !== "string" || !w.module) errs.push("watch.module: the file that looks once is required");
  if (w.every_seconds !== undefined && !(w.every_seconds > 0)) errs.push("watch.every_seconds: must be a positive number of seconds");
  if (!m.produces?.length) errs.push("watch: this cell produces nothing, so what it sees would reach nobody");
  return errs;
}

function serveProblems(s: ServeDecl, m: Partial<CellManifest>): string[] {
  const errs: string[] = [];
  if (typeof s !== "object" || Array.isArray(s)) {
    errs.push("serve: must be a table");
  } else {
    // A port in a cartridge is a machine's fact in a signed artefact. Refused rather than ignored, so
    // that a cartridge written against the old shape fails loudly instead of listening nowhere.
    if ((s as { port?: unknown }).port !== undefined)
      errs.push("serve.port: a window does not choose a port — the organism has one front door (STEM_CELL_CONSOLE_PORT) and mounts this cell at /cell/<name>/");
    const routes = s.routes ?? [];
    if (!Array.isArray(routes) || routes.length === 0) errs.push("serve.routes: at least one route required — a window with no routes is a port held for nothing");
    if (s.watch_seconds !== undefined && (typeof s.watch_seconds !== "number" || s.watch_seconds <= 0))
      errs.push("serve.watch_seconds: must be a positive number of seconds");
    // No rule about consumes[] here, deliberately. A page is not woken by the wire: the door runs its
    // snapshot, its watch interval and its render routes with the reserved SELF_TYPE, so a cell that only
    // draws itself consumes nothing at all — and six pages stopped listening to a generic tick.
    const seen = new Set<string>();
    for (const r of Array.isArray(routes) ? routes : []) {
      const at = `serve.routes.${r?.path ?? "?"}`;
      if (!r || typeof r.path !== "string" || !r.path.startsWith("/")) {
        errs.push(`${at}: path must be a string starting with "/"`);
        continue;
      }
      if (seen.has(r.path)) errs.push(`${at}: duplicate route path`);
      seen.add(r.path);
      if ((RESERVED_SERVE_PATHS as readonly string[]).includes(r.path))
        errs.push(`${at}: reserved — layer 2 answers ${RESERVED_SERVE_PATHS.join(" and ")} itself`);
      if (!SERVE_KINDS.includes(r.kind)) {
        errs.push(`${at}: kind must be one of ${SERVE_KINDS.join("|")}`);
        continue;
      }
      if (r.max_age_ms !== undefined) {
        if (r.kind !== "render") errs.push(`${at}: max_age_ms is for kind "render" — an artifact route never runs, so there is nothing to skip`);
        if (typeof r.max_age_ms !== "number" || !(r.max_age_ms > 0)) errs.push(`${at}: max_age_ms must be a positive number of milliseconds`);
      }
      if (r.kind === "artifact" || r.kind === "render") {
        if (!r.file || typeof r.file !== "string") errs.push(`${at}: kind "${r.kind}" needs a file to send`);
        if (r.dir) errs.push(`${at}: dir belongs to kind "static"`);
      }
      if (r.kind === "static") {
        if (!r.dir || typeof r.dir !== "string") errs.push(`${at}: kind "static" needs a dir to send from`);
        if (!r.path.endsWith("/")) errs.push(`${at}: a static route is a prefix — end the path with "/" so it cannot swallow a sibling path`);
        if (r.file) errs.push(`${at}: file belongs to kind "artifact" or "render"`);
      }
      if (r.kind === "invoke") {
        if (!r.type) errs.push(`${at}: kind "invoke" needs the envelope type it builds`);
        else if (!(m.consumes ?? []).includes(r.type))
          errs.push(`${at}: invokes "${r.type}", which this cell does not consume — a route cannot invent a wire (LAYERS R3)`);
      }
      if (r.kind === "emit") {
        if (!r.type) errs.push(`${at}: kind "emit" needs the envelope type it puts on the wire`);
        else if (!(m.produces ?? []).includes(r.type))
          errs.push(`${at}: emits "${r.type}", which this cell does not produce — a window may only send what its cell declares (LAYERS R3)`);
      }
    }
  }
  return errs;
}

export function validateManifest(m: Partial<CellManifest>): string[] {
  const errs: string[] = [];
  for (const f of ["name", "domain"] as const) {
    if (!m[f] || typeof m[f] !== "string") errs.push(`${f}: required string`);
  }
  if (m.workflow !== undefined && (!m.workflow || typeof m.workflow !== "string")) errs.push("workflow: the name of a chain, or no such line at all");
  const taken = NOT_WORKERS.get(m.name ?? "");
  if (taken) errs.push(`name: "${m.name}" is taken — the journal keeps under it ${taken}`);
  if (m.name === ANYBODY) errs.push(`name: "${ANYBODY}" means every worker in the owner's list of connections, so no worker can have it`);
  const steps = m.steps ?? [];
  if (!Array.isArray(steps) || steps.length === 0) errs.push("steps: at least one step required");

  const names = new Set<string>();
  for (const s of steps) {
    if (!s.name) errs.push("steps[]: every step needs a name");
    if (names.has(s.name)) errs.push(`steps.${s.name}: duplicate step name`);
    names.add(s.name);
    errs.push(...stepProblems(s, m));
  }

  // Invariant 9 is code here, not prose: a cell that can reach the model carries the throttles.
  if (steps.some(asksModel)) {
    if (m.queue_limit === undefined) errs.push("queue_limit: required when any step can call the model (invariant 9)");
    if (m.max_runs_per_hour === undefined) errs.push("max_runs_per_hour: required when any step can call the model (invariant 9)");
    if (!(m.needs ?? []).includes("model")) errs.push('needs: must include "model" when any step can call it — the runtime binds what you declare');
  }
  // `max_usd_per_hour` was accepted here, shown on the worker's page, and counted by nobody (found 2026-12-23).
  for (const key of Object.keys(m.budget ?? {})) {
    if (key !== "max_usd_per_run") errs.push(`budget.${key}: nobody counts it, so it would limit nothing — a worker's own limits are budget.max_usd_per_run and max_runs_per_hour`);
  }
  if (m.concurrency !== undefined && m.concurrency !== 1) {
    errs.push("concurrency: must be 1 (invariant 9) — parallelism is mitosis's job, not the cell's");
  }

  for (const n of m.needs ?? []) {
    if (!MEDIUM_PORTS.includes(n)) errs.push(`needs: unknown port "${n}" (medium offers: ${MEDIUM_PORTS.join(", ")})`);
  }
  // Invariant 10: a typo'd effect class would silently bypass the allowlist comparison.
  for (const ef of m.effects ?? []) {
    if (!EFFECT_CLASSES.includes(ef)) errs.push(`effects: unknown class "${ef}" (catalog: ${EFFECT_CLASSES.join(", ")})`);
  }
  if (m.trust !== undefined && m.trust !== "carry") errs.push(`trust: the only value is "carry" — not ${JSON.stringify(m.trust)}`);
  // An AI step must not be the last word.
  //
  // Both cells that judge or write with a model are followed by a deterministic step that reads what is on
  // disk and refuses what does not hold up — and that was a habit of two authors, not a rule. A cartridge
  // whose final step is a model is a cartridge that publishes whatever the model said, and the day one is
  // forged without a check nobody will notice until a claim reaches a client.
  //
  // The check is narrow on purpose: only the LAST step matters, because that is the one whose output layer
  // 2 publishes. An ai step in the middle is already answered by whatever comes after it.
  const last = steps[steps.length - 1];
  if (last && last.executor === "ai" && (m.produces ?? []).length > 0) {
    errs.push(
      `steps.${last.name}: an ai step is the last one, so its answer would be published unchecked — ` +
        `follow it with a code step that verifies the result (invariant 4: evidence wins)`,
    );
  }
  for (const st of steps) {
    if (st.when !== undefined && parseWhen(st.when) === undefined) {
      // A condition nobody can parse is worse than no condition: it would be silently true.
      errs.push(`steps.${st.name}.when: "${st.when}" is not <path> <op> <number> — the grammar is deliberately tiny`);
    }
  }

  // A malformed health block must not pass silently: it would read as "no checks declared" and the
  // landing gate would wave the cell through on a typo.
  const h = m.health;
  if (h !== undefined) {
    errs.push(...healthProblems(h, m.effects ?? []));
  }

  // A serve block that is wrong must not parse. Every failure below is one v2 hit at runtime, in
  // front of a person reloading a page: a route serving nothing, a static prefix that silently
  // matched everything, a POST inventing an envelope type nobody consumes.
  const s = m.serve;
  if (s !== undefined) {
    errs.push(...serveProblems(s, m));
  }
  if (m.watch !== undefined) errs.push(...watchProblems(m.watch, m));
  // A tab is a link to a window. Declaring one without the other is a link to nothing.
  if ((m.ui as { port?: unknown } | undefined)?.port !== undefined) {
    errs.push("ui.port: a tab does not carry a port — the console mounts this cell at /cell/<name>/ on the instance's one door");
  }
  if (m.ui !== undefined && m.serve === undefined) {
    errs.push("ui: this cell declares a console tab but no [serve] block — the tab would open a page nobody serves");
  }

  const codeSeen = new Set<string>();
  for (const c of m.codes ?? []) {
    if (!c || typeof c.code !== "string" || !/^P1-[a-z0-9-]+$/.test(c.code)) {
      errs.push(`codes: each code must match P1-<kebab> (got ${JSON.stringify(c?.code)})`);
      continue;
    }
    if (codeSeen.has(c.code)) errs.push(`codes.${c.code}: duplicate`);
    codeSeen.add(c.code);
  }
  return errs;
}

/**
 * The trap that sprang twice in v2 and cost two debugging sessions: in TOML, a bare key written
 * BELOW a table header belongs to that table. `effects = [...]` under `[budget]` silently becomes
 * `budget.effects`, and the cell declares no effects at all — which the boot gate then happily
 * allows, because a cell that needs nothing is a cell that needs nothing.
 *
 * It is not a parser bug and it cannot be fixed by being careful. So it is detected: any key we
 * expect at the top level, found nested inside a table, is an error naming the fix.
 */
const TOP_LEVEL_KEYS = ["name", "domain", "workflow", "consumes", "produces", "effects", "needs", "concurrency", "queue_limit", "max_runs_per_hour", "cell_version", "cell_contract_version", "trust"] as const;

export function misplacedKeys(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [table, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    for (const key of TOP_LEVEL_KEYS) {
      if (key in (value as Record<string, unknown>)) {
        out.push(`${table}.${key}: "${key}" belongs at the top level — a bare key below [${table}] becomes ${table}.${key}, and the declaration is silently lost. Move it above every table header.`);
      }
    }
  }
  return out;
}

export function parseManifest(toml: string): CellManifest {
  const raw = parseToml(toml) as Record<string, unknown>;
  const cell = (raw.cell ?? raw) as Partial<CellManifest> & { steps?: StepDef[] };
  const m: CellManifest = {
    name: cell.name ?? "",
    domain: cell.domain ?? "",
    ...(cell.workflow !== undefined ? { workflow: cell.workflow } : {}),
    cell_contract_version: typeof cell.cell_contract_version === "number" ? cell.cell_contract_version : 1,
    ...(cell.cell_version !== undefined ? { cell_version: cell.cell_version } : {}),
    consumes: cell.consumes ?? [],
    produces: cell.produces ?? [],
    concurrency: cell.concurrency ?? 1,
    ...(cell.queue_limit !== undefined ? { queue_limit: cell.queue_limit } : {}),
    ...(cell.max_runs_per_hour !== undefined ? { max_runs_per_hour: cell.max_runs_per_hour } : {}),
    ...(cell.budget !== undefined ? { budget: cell.budget } : {}),
    needs: (cell.needs ?? []) as MediumPort[],
    effects: (cell.effects ?? []) as EffectClass[],
    ...(cell.trust !== undefined ? { trust: cell.trust } : {}),
    codes: (cell.codes ?? []) as DomainCode[],
    ...(cell.ui !== undefined ? { ui: cell.ui as UiDecl } : {}),
    ...(cell.health !== undefined ? { health: cell.health as HealthDecl } : {}),
    ...(cell.serve !== undefined ? { serve: cell.serve as ServeDecl } : {}),
    ...(cell.watch !== undefined ? { watch: cell.watch as WatchDecl } : {}),
    steps: (cell.steps ?? []) as StepDef[],
  };
  const errs = [...misplacedKeys(raw), ...validateManifest(m)];
  if (errs.length) throw new Error(`manifest invalid:\n  - ${errs.join("\n  - ")}`);
  return m;
}

export function loadManifest(path: string): CellManifest {
  return parseManifest(readFileSync(path, "utf8"));
}

/** complexity-check, generically: how many steps live inside the cell. */
export const complexity = (m: CellManifest): number => m.steps.length;
