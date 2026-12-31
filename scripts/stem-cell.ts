#!/usr/bin/env tsx
// The organism's one command. Deliberately thin: everything it does, it does by building an envelope
// and handing it to layer 2, exactly like a sibling cell would.
//
//   stem-cell health                          would every cell work here?
//   stem-cell check [<cell>...]               types, tests, layer rule for the workers in <instance>/genome/
//   stem-cell tick <type> [--period day]      put one occasion on the wire (idempotent by time bucket)
//   stem-cell due                             every occasion whose time has come — cron calls this
//   stem-cell setup                           the questions after an install, asked again
//   stem-cell up                              pages, queue and clock in one command, where systemd is not
//   stem-cell reload                          what runs here reads its settings again
//   stem-cell workers                         which workers are on here, and what each one is for
//   stem-cell on|off <cell>                   switch one on (it asks for what that worker needs) or off
//   stem-cell secret <NAME>                   type a password or a key without showing it; it goes into .env
//   stem-cell run <cell> [--json '{...}']     enter one cell by parameters
//   stem-cell pump [<cell>] [--max 10] [--stay]  work the queue, once or for as long as it runs
//   stem-cell queue [<cell>]                  what lies in the queue; queue drop <cell> takes some of it out
//   stem-cell console [--port N]              every window in THIS process — development, one command
//   stem-cell cell <name>[:copy]              one cell as its own process: work the queue, and (copy 1) serve
//   stem-cell door [--port N]                 the door, proxying to whatever cells are running
//   stem-cell serve <cell> [--port N]         the same door, mounting one cell — for debugging one window
//   stem-cell inbox                           what is waiting for a person
//   stem-cell codes                           trouble codes currently standing
//   stem-cell cost [--json]                   the cheapening loop: which steps have earned "codable"
//   stem-cell rehearse <cell>/<step> [--json] a code draft tried on what the model has answered — for nothing
//   stem-cell measure <cell>/<step>           its past questions put to every model of this machine, and counted
//   stem-cell learn <cell>/<step>             code for a step, written from what its model has answered
//   stem-cell learned [<cell>/<step> [on|off|try]]  what was learned, how good it is, and who answers
//   stem-cell learned [<cell>] --goal 95 --sample 50   how often code has to be right before it answers alone
//   stem-cell learned [<cell>] --every 20 --tries 5   how often it is written anew until then, and when that ends
//   stem-cell learned give|take               code from one machine to another, signed, and tried before it is kept
//   stem-cell models [find|use|add|remove]    which models this machine may ask, and who asks which
//   stem-cell connect [add|try|allow|…]       outside services (mail, chat, calendar…), and who may call what
//   stem-cell place [add|try|remove]          who may be written to, where that is, and who is asked before
//   stem-cell partner [card|add|try|door|…]   firms whose machines speak with this one: orders and invoices, signed
//   stem-cell habits [mail|on|watch|never]    what the apprentice has seen you do, and what it may do for you
//   stem-cell report [--days 7]               the owner's report now, in the terminal
//   stem-cell receipts [<id>]                 what has left this machine, to whom, and who allowed it
//   stem-cell copy [<folder>]                 all that is known here, in one file that opens with a password
//   stem-cell move [<folder>]                 the same, and nobody works here any more
//   stem-cell restore <file>                  takes such a file in, on another machine or on this one
//   stem-cell trust <cell>/<step>             clear a de-optimized step — a HUMAN act, on purpose
//   stem-cell correct <cell> ["…"] [--forget N]  what its model shall do differently, in the owner's words
//   stem-cell view [add|remove|door]          links for people who may look at the pages and change nothing
//   stem-cell telemetry [send]                the runs, told to an OpenTelemetry collector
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
import { connect } from "./cli/connect.js";
import { copy, move } from "./cli/copy.js";
import { correct } from "./cli/correct.js";
import { habits } from "./cli/habits.js";
import { health } from "./cli/health.js";
import { mcp } from "./cli/mcp.js";
import { measureCmd } from "./cli/measure.js";
import { models } from "./cli/models.js";
import { learn, learned } from "./cli/learned.js";
import { partner } from "./cli/partner.js";
import { place } from "./cli/place.js";
import { door, supervise, windows, worker } from "./cli/processes.js";
import { pump } from "./cli/pump.js";
import { queue } from "./cli/queue.js";
import { receipts } from "./cli/receipts.js";
import { report } from "./cli/report.js";
import { rehearseCmd } from "./cli/rehearse.js";
import { codes, cost, inbox, time, trust } from "./cli/reports.js";
import { restore } from "./cli/restore.js";
import { setup } from "./cli/setup.js";
import { off, on, reload, secret, workers } from "./cli/switch.js";
import { telemetry } from "./cli/telemetry.js";
import { up } from "./cli/up.js";
import { view } from "./cli/view.js";
import { due, run, tick } from "./cli/work.js";

/** One screen for a person or an agent who has not read the source. Keep it in step with COMMANDS below. */
const HELP = `stem-cell <command> [args]   (instance: --instance <dir> or STEM_CELL_INSTANCE, default: this checkout)

First look (no model, no keys):   npm run try
Agents: skills/stem-cell/SKILL.md

  health [cell...]          is every worker (or only these) ready to work here; exit 1 if not
  check [cell...]           types, tests and layer rule for this machine's own workers (<instance>/genome/)
  setup                     the three questions after an install: which model may be asked, where to write to you, who begins
  up [--port N] [--door view|partner]   pages, queue and clock in one command, for a container or without systemd;
                            --door also keeps the door for visitors or for partners' machines open
  reload                    what runs here reads its settings again (.env, out/config/)
  workers                   which workers are on here, and what each one is for
  on <cell>                 switch one on; asks for the permission, the settings and the password it needs
                            ([--allow <permission>] [--set name=value] instead of the questions)
  off <cell>                switch it off; its messages wait
  secret <NAME>             type a password or a key without showing it; it goes into <instance>/.env
  run <cell> [--json '{}']  run one worker now with this input; its result goes on the queue
  pump [cell] [--max N]     let workers take the messages waiting for them; --stay goes on until it is stopped
  queue [cell]              what lies in the queue, for whom and since when
  queue drop <cell> [--type T] [--older 12h]   shows which of them would be dropped, and with --yes nobody does them any
                            more. What is in work or waits for its time stays; the journal keeps what was dropped
  tick <type> [--period P]  put a scheduled reason to work on the queue
  due                       which scheduled reasons to work have come
  cell <cell>[:copy]        keep one worker running as its own process (systemd starts this)
  console [--port N]        the workers' pages and HTTP routes on one door
  door | serve | supervise  serving and process supervision for a landed install
  inbox [<id> <choice>]     what waits for a human decision; with an id and a choice it is your answer
  codes                     trouble codes the workers raised
  cost | time | trust       which model steps could become code; timings; trust per step
  rehearse <cell>/<step>    try a step's code draft on the answers the model has given (free); --use N tries the
                            version N that was learned
  learn <cell>/<step>       let a model write code for this step from the answers it was given; the code is examined on
                            answers that were not shown, and runs beside the model for nothing. --from answers.jsonl
                            brings the answers that a model gave before; one line for each:
                            {"input": {"text": …}, "answer": …, "at": "2026-03-01T09:00:00Z", "provider": "openai"}
  learned                   which steps have code of their own by now and how good it is; learned <cell>/<step> shows
                            it, with on it answers instead of the model, with off never, with try it goes on learning
  learned [<cell>] --goal 95 --sample 50   how good is good enough: so many percent of its last so many answers. Code
                            that is not there yet stays beside the model
  learned [<cell>] --every 20 --tries 5   it is written anew after every so many answers of the model, until it gives
                            them all or so many tries in a row have brought nothing
  learned give|take         such code for another machine: learned give <cell>/<step> [file] writes it down signed and
                            without your letters; learned take <file> tries it on your own answers before it is kept
  models                    the models this machine may ask; models find looks for them, models use <name>
                            [--for <cell>] chooses, models add/remove edits the list
  connect                   the outside services of this machine: connect add <service> or <name> --url … or
                            <name> -- <command>; connect try <name> shows its tools; connect allow <name> <tool>
                            [--worker <cell>] lets a worker call one; also deny, call, remove
  place                     who may be written to: place add owner telegram (you: the workers ask you there, with
                            buttons), place add <name> mail <address>, or <service>/<tool> of connect; place try <name>
  partner                   a firm whose machine speaks with yours: partner card makes your card, partner add <name>
                            <their card> [--takes order,invoice] adds them, partner try <name> shows that it works,
                            partner door takes what they send over HTTP. Without a door it goes by mail
  habits                    an apprentice that watches what you do with your letters: habits mail shows it a mailbox;
                            it proves on the past year that it would have done the same, and asks for one habit at a
                            time; habits on|watch|never <kind> says it by hand
  report [--days 7]         what needs you, what was done, what it took and what it saved; stem-cell on owner-report
                            sends it to you once a week
  receipts [id]             what has left this machine: the words, to whom, who allowed it, how it came to that
  copy [folder or file]     everything this machine knows, in one file that opens with a password: the queue, the
                            settings, the secrets, the memory of the workers. --keep 7 deletes the older ones there
  move [folder or file]     the same, and the workers stop here for good; move --undo lets them go on
  restore <file>            takes such a file in. What was here is put aside, not deleted
  measure <cell>/<step>     put its past questions to every model and count who agrees, for how much
                            ([--models a,b] [--cases 10] [--max-usd 1] [--reference <name>] [--answers])
  correct <cell> ["..."]    tell a worker's model what to do differently; without words: the list; --forget N
  view                      who may look at the pages: view add <name> [--pages a,b] [--days 30] makes a link,
                            view remove <name> ends it, view door opens the door for them (read-only)
  telemetry                 tell the runs to OpenTelemetry (Grafana, Jaeger, Langfuse…): the door does it when
                            OTEL_EXPORTER_OTLP_ENDPOINT is set; telemetry send [--since 7d] does it now
  mcp                       read-only MCP server on stdio: workers, runs, waiting

No model is asked until one is chosen: stem-cell models find, then stem-cell models use <name>. It may be the Claude
Code or Codex program, Ollama on this machine (free, nothing leaves), or any service with an OpenAI-shaped API.
For one process: STEM_CELL_MODEL_CMD=claude, =codex or =ollama, and STEM_CELL_MODEL=<model>.`;

interface Command {
  run(m: Medium, args: Args): number | Promise<number>;
  options?: Options;
  /** how many names it takes; none by default */
  names?: number;
}

const text = { type: "string" } as const;
const yes = { type: "boolean" } as const;
const several = { type: "string", multiple: true } as const;
const window: Options = { port: text, interval: text, "no-snapshot": yes };

const COMMANDS: Record<string, Command> = {
  health: { run: health, names: Infinity },
  check: { run: (_m, args) => checkOwn(ROOT, INSTANCE, args.names), names: Infinity },
  workers: { run: workers },
  on: { run: on, names: 1, options: { allow: several, set: several } },
  off: { run: off, names: 1 },
  secret: { run: secret, names: 1 },
  setup: { run: setup },
  reload: { run: reload },
  up: { run: up, options: { port: text, door: several } },
  tick: { run: tick, names: 1, options: { period: text } },
  due: { run: due },
  run: { run, names: 1, options: { json: text, key: text } },
  pump: { run: pump, names: 1, options: { max: text, stay: yes } },
  queue: { run: queue, names: 2, options: { type: text, older: text, yes } },
  console: { run: (m, args) => windows(m, args, false), options: window },
  serve: { run: (m, args) => windows(m, args, true), names: 1, options: window },
  cell: { run: worker, names: 1 },
  door: { run: door, options: { port: text } },
  supervise: { run: supervise, options: { restart: yes } },
  inbox: { run: inbox, names: Infinity },
  place: { run: place, names: Infinity, options: { args: text, own: yes, ask: text, hold: text, mistake: text, allow: several } },
  partner: { run: partner, names: Infinity, options: { name: text, mail: yes, url: text, takes: text, ask: text, mistake: text, hold: text, yes, allow: several, port: text } },
  habits: { run: habits, names: Infinity, options: { allow: several } },
  receipts: { run: receipts, names: 1, options: { json: yes, max: text } },
  copy: { run: copy, names: 1, options: { keep: text } },
  move: { run: move, names: 1, options: { undo: yes } },
  restore: { run: restore, names: 1, options: { queue: text } },
  codes: { run: codes },
  cost: { run: cost, options: { json: yes } },
  time: { run: time, options: { json: yes, since: text, cell: text } },
  rehearse: { run: rehearseCmd, names: 1, options: { json: yes, use: text } },
  learn: { run: learn, names: 1, options: { allow: several, from: text } },
  learned: { run: learned, names: 3, options: { use: text, goal: text, sample: text, every: text, tries: text, yes } },
  report: { run: report, names: 0, options: { days: text, json: yes } },
  measure: { run: measureCmd, names: 1, options: { models: text, cases: text, "max-usd": text, reference: text, answers: yes, json: yes } },
  models: { run: models, names: 2, options: { for: text, via: text, url: text, model: text, "key-env": text, price: text } },
  connect: { run: connect, names: Infinity, options: { url: text, key: text, env: several, set: several, worker: text, write: yes } },
  trust: { run: trust, names: 1 },
  correct: { run: correct, names: Infinity, options: { forget: text } },
  view: { run: view, names: 2, options: { pages: text, days: text, port: text } },
  telemetry: { run: telemetry, names: 1, options: { since: text } },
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
  const rests = m.delivery.paused?.();
  if (rests && name !== "move") console.error(`⚠️  nobody works here now: ${rests}`);
  try {
    return await command.run(m, args);
  } finally {
    m.delivery.close();
    m.budget.close();
    m.progress?.close();
    await m.tools?.close?.();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`✗ ${hideSecrets(e instanceof Error ? e.message : String(e))}`);
    process.exit(1);
  },
);
