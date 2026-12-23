#!/usr/bin/env tsx
// The organism's one command. Deliberately thin: everything it does, it does by building an envelope
// and handing it to layer 2, exactly like a sibling cell would.
//
//   stem-cell health                          would every cell work here?
//   stem-cell check [<cell>...]               types, tests, layer rule for the workers in <instance>/genome/
//   stem-cell tick <type> [--period day]      put one occasion on the wire (idempotent by time bucket)
//   stem-cell due                             every occasion whose time has come — cron calls this
//   stem-cell run <cell> [--json '{...}']     enter one cell by parameters
//   stem-cell pump [<cell>] [--max 10]        work the queue
//   stem-cell console [--port N]              every window in THIS process — development, one command
//   stem-cell cell <name>[:copy]              one cell as its own process: work the queue, and (copy 1) serve
//   stem-cell door [--port N]                 the door, proxying to whatever cells are running
//   stem-cell serve <cell> [--port N]         the same door, mounting one cell — for debugging one window
//   stem-cell inbox                           what is waiting for a person
//   stem-cell codes                           trouble codes currently standing
//   stem-cell cost [--json]                   the cheapening loop: which steps have earned "codable"
//   stem-cell rehearse <cell>/<step> [--json] a code draft tried on what the model has answered — for nothing
//   stem-cell trust <cell>/<step>             clear a de-optimized step — a HUMAN act, on purpose
//   stem-cell correct <cell> ["…"] [--forget N]  what its model shall do differently, in the owner's words
//   stem-cell mcp                             a read-only MCP server on stdio: workers, runs, what waits
//
// `run` is the parameter door from docs/LAYERS.md R1 — and it is not a shortcut past anything: it
// enqueues and then works the queue, so the record, the budget and the idempotency check are the
// same as for a message that arrived on its own.
//
// The commands themselves live in scripts/cli/, a file per kind of question; this file is the list of them.
import type { Medium } from "@stem-cell/medium";
import { hideSecrets } from "../cell/src/secrets.js";
import { checkOwn } from "./check-own.js";
import { readArgs, type Args, type Options } from "./cli/args.js";
import { INSTANCE, ROOT, found, medium } from "./cli/context.js";
import { correct } from "./cli/correct.js";
import { health } from "./cli/health.js";
import { mcp } from "./cli/mcp.js";
import { door, supervise, windows, worker } from "./cli/processes.js";
import { rehearseCmd } from "./cli/rehearse.js";
import { codes, cost, inbox, time, trust } from "./cli/reports.js";
import { due, pump, run, tick } from "./cli/work.js";

/** One screen for a person or an agent who has not read the source. Keep it in step with COMMANDS below. */
const HELP = `stem-cell <command> [args]   (instance: --instance <dir> or STEM_CELL_INSTANCE, default: this checkout)

First look (no model, no keys):   npm run try
Agents: skills/stem-cell/SKILL.md

  health [cell...]          is every worker (or only these) ready to work here; exit 1 if not
  check [cell...]           types, tests and layer rule for this machine's own workers (<instance>/genome/)
  run <cell> [--json '{}']  run one worker now with this input; its result goes on the queue
  pump [cell] [--max N]     let workers take the messages waiting for them
  tick <type> [--period P]  put a scheduled reason to work on the queue
  due                       which scheduled reasons to work have come
  cell <cell>[:copy]        keep one worker running as its own process (systemd starts this)
  console [--port N]        the workers' pages and HTTP routes on one door
  door | serve | supervise  serving and process supervision for a landed install
  inbox                     what waits for a human decision
  codes                     trouble codes the workers raised
  cost | time | trust       which model steps could become code; timings; trust per step
  rehearse <cell>/<step>    try a step's code draft on the answers the model has given (free)
  correct <cell> ["..."]    tell a worker's model what to do differently; without words: the list; --forget N
  mcp                       read-only MCP server on stdio: workers, runs, waiting

A model is off until STEM_CELL_MODEL_CMD=claude or =codex names a logged-in CLI, or =ollama a model on this
machine (STEM_CELL_MODEL=<tag>, free, nothing leaves).`;

interface Command {
  run(m: Medium, args: Args): number | Promise<number>;
  options?: Options;
  /** how many names it takes; none by default */
  names?: number;
}

const text = { type: "string" } as const;
const yes = { type: "boolean" } as const;
const window: Options = { port: text, interval: text, "no-snapshot": yes };

const COMMANDS: Record<string, Command> = {
  health: { run: health, names: Infinity },
  check: { run: (_m, args) => checkOwn(ROOT, INSTANCE, args.names), names: Infinity },
  tick: { run: tick, names: 1, options: { period: text } },
  due: { run: due },
  run: { run, names: 1, options: { json: text, key: text } },
  pump: { run: pump, names: 1, options: { max: text } },
  console: { run: (m, args) => windows(m, args, false), options: window },
  serve: { run: (m, args) => windows(m, args, true), names: 1, options: window },
  cell: { run: worker, names: 1 },
  door: { run: door, options: { port: text } },
  supervise: { run: supervise, options: { restart: yes } },
  inbox: { run: inbox },
  codes: { run: codes },
  cost: { run: cost, options: { json: yes } },
  time: { run: time, options: { json: yes, since: text, cell: text } },
  rehearse: { run: rehearseCmd, names: 1, options: { json: yes } },
  trust: { run: trust, names: 1 },
  correct: { run: correct, names: Infinity, options: { forget: text } },
  mcp: { run: mcp },
};

async function main(argv: string[]): Promise<number> {
  const name = argv[0] ?? "health";
  if (["help", "--help", "-h"].includes(name)) {
    console.log(HELP);
    return 0;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) {
    console.error(`unknown command "${name}"\n\n${HELP}`);
    return 2;
  }
  // Under MCP, stdout IS the protocol: one stray "journal carried over" line and the client drops the
  // connection. Everything this process says for a human goes to stderr from here on.
  if (name === "mcp") console.log = (...a: unknown[]) => console.error(...a);
  // `health` and `check` print these as red lines of their own; everywhere else silence would look like "it runs"
  if (name !== "health" && name !== "check") for (const b of found.broken) console.error(`⚠️  ${b.name} (${b.root}) is not used: ${b.problem}`);

  const args = readArgs(argv.slice(1), command.options, command.names);
  const m = medium();
  try {
    return await command.run(m, args);
  } finally {
    m.delivery.close();
    m.budget.close();
    m.progress?.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`✗ ${hideSecrets(e instanceof Error ? e.message : String(e))}`);
    process.exit(1);
  },
);
