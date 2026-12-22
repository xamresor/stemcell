# Stem Cell

AI workers that live on your own server and do routine work: collect leads, draft replies, put together a
morning brief, keep a small client file in order. Your data stays on your machine. Every run shows what it
cost.

Site: [stemcell.sereda.lv](https://stemcell.sereda.lv). It pairs with
[Knowledge Index](https://github.com/xamresor/postgres-knowledge-index), our code search for AI agents.

License: [AGPL-3.0](LICENSE). Author: Romans Sereda, Riga.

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
- **Files decide, not words.** After a step that used a model, a code step opens the files and checks them.
  If the model said "done" and the disk is empty, the work is not done.
- **Unclear work goes to a human**, as a question with a name and a deadline. A missed deadline approves
  nothing.
- **The machine grants permissions.** Anything outside the worker's folder (send mail, write elsewhere, give
  text to a model) is declared up front. If it does not match what the machine allows, the worker does not
  start.
- **The operating system keeps each worker in its lane** when you switch the jail on
  (`"sandbox": {"mode": "bwrap"}` in `config/organism.json`). A worker then runs in bubblewrap: the system
  read-only, its own folders writable, other workers' folders and the machine's config read-only, and no network
  for the workers you list as offline. Off by default; details in `scripts/systemd/README.md`.
- **The model has no hands.** A model step gets no tools, none of the services connected to the owner's
  account, and none of the owner's settings. A step that must read code asks for read tools and names the
  folders; files it wants to leave travel in its answer and the engine writes them after checking the path.
  Before 3.25.0 this was a deny list, and a step could read any file the owner could.
- **Money is reserved before every model call** and charged after. With no money left, the worker sleeps
  instead of going negative.
- **Steps can earn the right to become plain code.** A model step that keeps giving the same answer can be
  replaced by code, with no model and no cost. If it drifts, it goes back to the model.

## Run it

**Coding agents:** read [`skills/stem-cell/SKILL.md`](skills/stem-cell/SKILL.md) first. It installs, chains two
workers and writes a new one in a few commands, without the long docs.

```bash
npm install
npm run try                           # one minute: two workers pass a message through the queue
npm run check                         # types, lint, tests, layer boundaries, catalogue freshness
npm run mutations                     # does the installer notice a broken package?
harness/cleanroom/cleanroom.sh run    # does it install on a wiped machine? (needs docker)

npx tsx scripts/stem-cell.ts health   # is every worker ready to work here
npx tsx scripts/stem-cell.ts due      # which scheduled reasons to work have come
npx tsx scripts/stem-cell.ts pump     # work through the message queue
npx tsx scripts/stem-cell.ts console  # open the workers' pages (one entry point)
npx tsx scripts/stem-cell.ts cost     # which steps have earned the right to become code
npx tsx scripts/stem-cell.ts mcp      # read-only MCP server on stdio: workers, runs, what waits for you
npx tsx scripts/github-relay.ts --help   # GitHub webhooks into one worker: signature, redeliveries
npm run playgrounds                   # one organism, several different businesses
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

A name that Stem Cell already ships is refused and shown in red, so an update cannot quietly swap one worker for
another. How to write one: [`skills/stem-cell/SKILL.md`](skills/stem-cell/SKILL.md), section 3.

## Install on a server

```bash
openssl genpkey -algorithm ed25519 -out release.pem
openssl pkey -in release.pem -pubout -out release.pem.pub

STEM_CELL_SIGNING_KEY=release.pem npx tsx scripts/pack.ts
npx tsx scripts/land.ts --package dist/stem-cell-<version>.tar.gz \
                        --manifest dist/landing-<version>.json \
                        --target ~/stem-cell --key release.pem.pub
```

The new version is unpacked next to the running one. The signature and every file are checked, old data is
connected, and every worker is asked "ready?". Only then does the switch happen. A red check switches
nothing, and the previous version keeps running. `scripts/systemd/` has the units to keep it running.

Measured: the first install took 4 seconds of machine time and 2 h 35 min of human time. On a familiar
machine the human part was 34 minutes.

## What is in the box

35 workers in `genome/`, 557 tests. Some of them: lead collectors for two Latvian marketplaces
(`getapro-collect`, `sslv-it-collect`), `lead-triage`, `lead-letter`, `tg-desk` (the owner's Telegram desk),
`mail-gateway`, a small CRM (`crm-gather`, `crm-view`), `day-collect` and `day-brief`, `weekly-digest`,
`doc-search`, `code-graph`, `cell-smith` (drafts new workers), `nurse` (watches the others) and `runs-page`.
The full list is generated into `registry/cells.toml`.

Models: Claude or Codex through their command-line tools; the model is a replaceable part of the medium.

## With Aegis: a payment that waits for a person

`npx tsx examples/aegis/run.ts` runs four workers with Knowledge Index records and the real
[Aegis](https://github.com/Christianlamas062/aegis-action-firewall) in front of a made-up bank. A clean payment goes
out by itself; one that a stranger's letter touched waits for a person. See `examples/aegis/README.md`.

## Docs

Start with `docs/PLAIN.md`. It and `docs/STATUS.md` are in English; the other long docs are in Russian for now:

| | |
|---|---|
| `docs/PLAIN.md` | the whole design in plain words, with a glossary (Russian original: `docs/PLAIN.ru.md`) |
| `docs/LAYERS.md` | the same design in engineering terms, with the reason for each decision |
| `CLAUDE.md` | the ten rules every change must keep (also read by coding agents) |
| `docs/STATUS.md` | what works, what does not, and what comes next |
| `docs/PRIOR_ART.md` | who reached these ideas before us |
| `CHANGELOG.md` | what changed in each version and which defect it caught |
| `harness/README.md` | four ways not to take this code on trust |

## Works with

[Knowledge Index](https://knowledge-index.sereda.lv): open-source code search for AI agents, for workers that
need to know a codebase.
