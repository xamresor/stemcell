# Stem Cell

AI workers that live on your own server and do routine work: collect leads, draft replies, put together a
morning brief, keep a small client file in order. Your data stays on your machine. Two things leave it: what
you have it send, and the text a cloud model has to read. With a local model the second stays too. Every run
shows what it cost, or says that the price is not known.

Site: [stemcell.sereda.lv](https://stemcell.sereda.lv). It pairs with
[Knowledge Index](https://github.com/xamresor/postgres-knowledge-index), our code search for AI agents.

License: [AGPL-3.0](LICENSE). Author: Romans Sereda, Riga.

## One command

```bash
curl -fsSL https://github.com/xamresor/stemcell/releases/latest/download/install.sh | sh
```

For Linux, without root. It brings its own Node when there is none, puts everything into `~/stem-cell`, starts with
the machine, and asks three questions: which model the workers may ask, where they may write to you, and who shall
begin. Until you switch a worker on, nothing runs that you did not ask for. The same command later brings the next
version. On a bare Ubuntu 24.04 the first install took 26 seconds.

What you can tell it then, in the order in which you need it, and how to remove it: **[docs/GUIDE.md](docs/GUIDE.md)**.

## How it is built

Each worker (a **cell**) is one folder:

```
genome/day-brief/
  cell.toml     what it takes, what it produces, what it needs, what it may touch, how to check it is ready, its steps
  config.json   settings; never passwords or keys
  steps/        the steps: plain code or a call to a model (the prompt lives in cell.toml)
  test/         its own tests
```

Everything else is written once and shared by all workers, in three layers:

1. **Medium:** queue, journal, wallet, clock, model access. Replaceable: another queue or another model
   does not change the workers.
2. **Cell:** the common body of every worker. It takes a message, checks the worker's permissions,
   reserves money, runs the steps, checks the result on disk, writes the journal and announces it is done.
3. **Genome:** the worker's own steps. Everything specific to one job lives here and only here.

`scripts/lint-layers.ts` refuses a worker whose code is not in `steps/`, and any layer that reaches upward.

## Why you can check it

- **Workers never call each other.** A worker announces "this happened". Any worker that declared it wants
  that kind of message picks it up. Nobody assigns tasks.
- **The result is checked in the files.** After a step that used a model, a code step opens the files and checks them.
  If the model said "done" and there is no file, the step counts as failed.
- **Unclear work goes to a human.** A named person gets a question with a deadline. If nobody answers in time, the
  task stays unapproved.
- **The machine grants permissions.** Anything outside the worker's folder (send mail, write elsewhere, give
  text to a model) is declared up front. If it does not match what the machine allows, the worker does not
  start.
- **The operating system keeps each worker in its lane.** An install switches the jail on where bubblewrap works. A
  worker then sees the system read-only and an empty home, writes into its own folders only, cannot read the
  passwords, and has no network if you list it as offline. The model is asked by the process outside. `health` says
  when the jail is off. In a clone it is off (`"sandbox": {"mode": "bwrap"}` in `config/organism.json`). Details in
  `scripts/systemd/README.md`.
- **Letters leave through one worker,** and one made from a stranger's text is shown to you first. What has left has a
  receipt: the words, to whom, who allowed it, how it came to that (`stem-cell receipts`).
- **The model has no hands.** A model step gets no tools, none of the services connected to the owner's
  account, and none of the owner's settings. A step that must read code asks for read tools and names the
  folders; files it wants to leave travel in its answer and the engine writes them after checking the path.
  Before 3.25.0 this was a deny list, and a step could read any file the owner could.
- **Money is reserved before every model call** and charged after. There is a limit for one run, for one day
  and for everything together. With no money left, the worker sleeps instead of going negative. A price nobody
  named is shown as unknown and counted at the whole reserve, never as zero.
- **After a crash the work goes on where it stopped.** An answer the worker has saved is not bought again, and a
  letter that went is not sent again. If nobody can tell whether it went, a person is asked. The tests kill a worker
  before and after every single thing it writes.
- **When the model cannot be asked, the work waits:** its limit is reached, or the service is down. That is not
  counted as a failure.
- **You can tell it what to do differently.** `stem-cell correct lead-triage "never take work in another city"`:
  the model reads that line before every answer. It lives on your machine, and an update does not take it away.
- **Steps earn the right to become plain code.** A model writes the code from its own past answers, the code passes an
  exam on answers it has not seen, runs beside the model for a while, and then you are asked. From then on it answers for
  nothing. Where it is not sure the model answers that one case, and code that drifts goes back.

## Look at it without installing

**Coding agents:** read [`skills/stem-cell/SKILL.md`](skills/stem-cell/SKILL.md) first. It installs, chains two
workers and writes a new one in a few commands, without the long docs.

```bash
npm install
npm run try                              # one minute: two workers pass a message through the queue
npx tsx examples/github-issue/run.ts     # an issue on GitHub, and its answer after a person's yes
npx tsx examples/two-firms/run.ts        # a bakery's machine orders from a mill's machine, and is billed

npx tsx scripts/stem-cell.ts help        # every command; after an install it is just `stem-cell`
npx tsx scripts/stem-cell.ts mcp         # read-only MCP server on stdio: workers, runs, what waits for you
npx tsx scripts/github-relay.ts --help   # GitHub webhooks into one worker: signature, redeliveries
```

Nothing in these three examples needs a model, a key or an account. To take the code apart:

```bash
npm run check                         # types, lint, tests, layer boundaries, catalogue freshness
npm run mutations                     # does the installer notice a broken package?
harness/cleanroom/cleanroom.sh run    # does it install on a wiped machine? (needs docker)
npm run playgrounds                   # one organism, several different businesses
npm run stress                        # many copies, and a process killed at every write
npx tsx scripts/graph.ts              # map: who passes what to whom
```

Workers that need outside accounts (Google, Jira, a mailbox) ship disabled. Settings for a machine go into
`out/config/cells/<name>.json` there.

The **Runs** tab in the console shows every run of every worker, newest first: its steps, who did each one
(code or the model), time, cost and outcome. Filters are in the address: `?status=failed&cell=lead-triage`.

**Ask it from your agent.** `stem-cell mcp` is a read-only MCP server with three tools: `workers`, `runs`,
`waiting`. It cannot start work or spend money. For Claude Code, in `.mcp.json`:

```json
{ "mcpServers": { "stem-cell": { "command": "npx", "args": ["tsx", "scripts/stem-cell.ts", "mcp"],
  "cwd": "/path/to/stemcell", "env": { "STEM_CELL_INSTANCE": "/path/to/instance" } } } }
```

## Your own workers stay yours

Workers you write live in `$STEM_CELL_INSTANCE/genome/<name>/`, next to your data and outside this repository. Make
that folder a private git repository of its own. The engine reads both folders: `git pull` or a new release does not
touch yours.

```bash
export STEM_CELL_INSTANCE=$HOME/stem-cell-data
npx tsx scripts/stem-cell.ts check     # types, tests and the layer rule for your workers only
npx tsx scripts/stem-cell.ts health    # theirs and yours
```

A name that Stem Cell already ships is refused and shown in red, so an update cannot swap one worker for
another. How to write one: [`skills/stem-cell/SKILL.md`](skills/stem-cell/SKILL.md), section 3.

## A package of your own

The one command brings our release. To make one from your own copy of the code, with your own key:

```bash
openssl genpkey -algorithm ed25519 -out release.pem
openssl pkey -in release.pem -pubout -out release.pem.pub

STEM_CELL_SIGNING_KEY=release.pem npx tsx scripts/pack.ts     # dist/: the package, its manifest, install.sh
npx tsx scripts/land.ts --package dist/stem-cell-<version>.tar.gz \
                        --manifest dist/landing-<version>.json \
                        --target ~/stem-cell --key release.pem.pub
```

The new version is unpacked next to the running one. The signature and every file are checked, old data is
connected, and every worker is asked "ready?". Only then does the switch happen. If any check
fails, the previous version keeps running. `scripts/systemd/` has the units to keep it running.

## What is in the box

42 workers in `genome/`, 1201 tests. `stem-cell workers` says of each what it is for. Some of them:

- **mail and messages:** `mail-gateway`, `telegram-gateway`, `courier` (the address book, and what happens before a letter
  leaves), `human-inbox` (the questions that wait for you), `partner-gateway` (orders from the machines of other firms);
- **leads:** collectors for two Latvian marketplaces, `lead-triage`, `lead-letter`, `tg-desk`;
- **the office:** a small card file (`crm-gather`, `crm-view`), `day-brief`, `weekly-digest`, `doc-search`, `code-graph`;
- **that look after the others:** `nurse`, `owner-report`, `step-smith` (has code written for a step), `step-switch`
  (asks you whether it may answer), `apprentice` (learns your habits with letters), `cell-smith` (drafts new
  workers), `runs-page`.

**Models:** Claude or Codex through their command-line tools, a model on your own machine through
[Ollama](https://ollama.com), or any service with an OpenAI-shaped API, also one in your own house.
`stem-cell measure` puts a step's past questions to all of them and says which cheap one gives the same answers.

**Services:** GitHub, a mailbox, Google, Notion, Jira, Slack, Home Assistant, n8n, Zapier and a folder are known by
name, and any other server that speaks [MCP](https://modelcontextprotocol.io) can be added. They are connected once
for all workers, and each tool is allowed by hand.

## With Aegis: a payment that waits for a person

`npx tsx examples/aegis/run.ts` runs four workers with Knowledge Index records and the real
[Aegis](https://github.com/Christianlamas062/aegis-action-firewall) in front of a made-up bank. A clean payment goes
out by itself; one that a stranger's letter touched waits for a person. See `examples/aegis/README.md`.

## Docs

Start with `docs/GUIDE.md` to use it, or with `docs/PLAIN.md` to understand it. `CLAUDE.md`, `CHANGELOG.md` and
`docs/HISTORY.md` are in Russian for now:

| | |
|---|---|
| `docs/GUIDE.md` | every command, in the order in which a person needs it |
| `docs/PLAIN.md` | the whole design in plain words, with a glossary (in Russian: `docs/PLAIN.ru.md`) |
| `docs/LAYERS.md` | the same design in engineering terms, with the reason for each decision |
| `CLAUDE.md` | the ten rules every change must keep (also read by coding agents) |
| `docs/STATUS.md` | what works, what does not, and what comes next |
| `docs/PARTNERS.md` | what the machines of two firms say to each other, exactly |
| `docs/PRIOR_ART.md` | who reached these ideas before us |
| `CHANGELOG.md` | what changed in each version and which defect it caught |
| `harness/README.md` | five ways not to take this code on trust |

## Works with

[Knowledge Index](https://knowledge-index.sereda.lv): open-source code search for AI agents, for workers that
need to know a codebase.
