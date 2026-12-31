# Three layers

The design lives here. `README.md` is how to run it, `CLAUDE.md` is the rulebook, `STATUS.md` is what
is done. None of them repeat this page.

```
   ┌──────────────────────────────────────────────────────┐
   │  3 · GENOME   genome/<name>/   the code the cell runs  │  open · changeable · matures ai→code
   ├──────────────────────────────────────────────────────┤
   │  2 · CELL     cell/            A2A+ in, A2A+ out       │  ours · signed · one behaviour
   ├──────────────────────────────────────────────────────┤
   │  1 · MEDIUM   medium/          delivery · journal ·    │  anything · swappable · the client's
   │                                budget · clock · model  │
   └──────────────────────────────────────────────────────┘
```

The shape is Laravel Actions, and not by accident — the isomorphism was checked in July before any of
this was written. Everything up to `handle()` is the cell; `handle()` is the genome; what the cell
talks to is the medium.

**Why the layers are drawn here rather than described.** In v2 the boundary between machinery and
logic existed only in prose, and fourteen cells crossed it: about 1600 lines of plumbing, most of it
declarations wearing TypeScript's clothes — `probes:` in fourteen cells, `needs:` in fourteen,
`serve:` in six. Nobody did anything wrong. A rule only a human can check is a rule that drifts, so
`scripts/lint-layers.ts` checks these.

## 1 · The medium

Everything the organism needs from the world and owns none of.

It can be anything: a SQLite spool on one box, NATS across three, or nothing at all — a single cell
with no bus gets a medium whose delivery is an in-memory queue living for one run. The layer above
cannot tell, which is what makes this a layer rather than an aspiration.

It is the client's, it is open, and its hashes are pinned in the instance so that a well-meant `ssh`
and a quick fix are visible. **That check is against accidents, not adversaries** — on someone else's
server the owner can switch off anything we write.

The medium never learns the message format. v2's bus parsed the envelope to find the idempotency key,
which made the wire an expert on the wire, so the day the envelope became an A2A task the bus needed
editing. Delivery now takes a dedupe key, a type to index, and an opaque body; there is no `JSON.parse`
in layer 1.

## 2 · The cell

One binary. A2A+ in, A2A+ out, and in between everything that is the same for every cell in the world:
claim or be called · authorize the declared effects against the deployment allowlist · throttle ·
hold the budget · deduplicate · **call the genome** · judge by evidence · record · emit.

A cell contains no code of its own. If it seems to need some, that code is machinery and belongs here.

Four things left the cell and are not coming back:

- **`backend`** — which model answers is the medium's business; a mock run swaps a port.
- **`cycle`** — everything starts from an envelope. What is outside and sends none is looked at by a watcher: `[watch]`
  names a module that looks once, and layer 2 keeps looking, asks again when the place does not answer, and puts only what
  is new on the wire (`cell/src/watch.ts`). Until 2026-12-24 a gateway was asked by a tick a minute instead, and nearly
  every run of it found nothing.
- **`probes` as code** — they were always declarations. `health.paths/writable/commands` interpolate
  `{{config.x}}`, which is the one case v2 genuinely needed a program for.
- **`serve` as a handler** — six cells each carried a small web server, because v2 asked them for a
  `handler(req, res)`: URL parsing, content types, a traversal guard written three different ways
  (one of them wrong), an SSE fan-out copied twice. A window is now `[serve]` plus routes, and four
  kinds covered all six: `artifact` (send what the genome wrote) · `static` (a tree, no listing) ·
  `render` (run, then send; never a workflow that asks a model) · `invoke` (a POST becomes an envelope).
  The last one matters most: an HTTP request gets no private path into a cell — it goes through the
  queue like a sibling would (R1), and its body is data, never instructions.

## 3 · The genome

The code the cell runs, and the only thing that differs between two cells: a prompt, a module, a
worker in another language, or the same step in two forms while it crystallizes.

**One organism, one genome.** Biology is worth copying properly: every cell carries the same genome
and what makes a liver cell a liver cell is which part is expressed. So the genome is the whole
catalogue, `genome/<name>/` is one gene, and a running cell expresses one of them. Differentiation is
which gene is switched on, and when cell-smith writes a new cell it is writing a new gene — a sentence
that is now literally true.

---

## The rules

**R1 · One way in.** A cell is entered by a message from the wire or by call parameters, and these are
not two paths: `invoke` builds an envelope and works the queue. So the record, the budget, the
idempotency check and the verdict cannot differ by which door was used, and there is nothing to be in
a hurry past. "No bus" is not a branch — it is an empty medium.

**R2 · Parameters are the fallback, not the choice.** Where a bus exists it is required: a parameter
call enqueues and waits. Parameters exist for one cell with no bus at all.

**R3 · A2A+ is native in and out — the routing stays ours.** We take the message shape; its task states
are semantic twins of ours and `INPUT_REQUIRED` *is* `needs_human`. We do not take its addressing. The
moment a sender names a recipient, the contact rule is dead and something must know the whole diagram.
Delivery is `produces[] ∩ consumes[]` and nothing else.

**R4 · Their version is not ours.** Every stored envelope pins `contract_version`, so an old row still
reads after A2A's next breaking release. One field.

**R5 · Declarations live in the manifest** — needs, probes, serve, effects. A declaration findable only
by reading TypeScript is a declaration nobody reads: not the gate, not health, not the client asking
what this may touch.

**R6 · A signature is a label, not a lock.** It says where a cell came from and that nothing changed on
the way. It cannot control what the machine's owner does. Ours carry our signature, cells forged on
site carry the instance's, and provenance is then visible from the file itself.

**R7 · The forge reads shape, not content.** Recon may read schemas, field names, types, counts, response
shapes — never rows, mail bodies or names. A filter sits between recon and the model, and a test proves
it ran. Real values, when genuinely needed, are a human-approved list.

(2026-12-23: this holds for the smith that builds workers. `genome/step-smith` writes code for one step from what a
model has answered there, and a rule cannot be read off a shape. So it does show real letters to a model, but only to one
of the maker that has read them already or to one on this machine; it ships switched off; and what comes out is
treated as a stranger's program, see "Learned code" below.)

**R8 · There are two kinds of cell, and they are allowed different things.**

The invariants above are written for a cell that does WORK. A cell that draws a SCREEN has a different
honest shape, and pretending otherwise makes one of them look broken. So name them:

|                          | **worker**                                    | **storefront**                                    |
|--------------------------|-----------------------------------------------|---------------------------------------------------|
| what it is for           | moving the world one envelope at a time        | showing a person what is true right now            |
| entered by               | the wire (`consumes[]`)                        | a person opening a page, and the wire              |
| state held in memory     | **a smell** — see below                        | **legitimate** — that is what a screen is           |
| what survives a restart  | everything that mattered                       | nothing has to; the next render rebuilds it        |
| copies                   | as many as the queue needs                     | copy 1 mounts the window; the rest work the queue  |

**A worker with a fat hand is a smell.** It is claimed a message, it may die halfway, and another copy
will reclaim that message and start again from the envelope. Anything it was holding in memory is gone,
and anything it needed that was only in memory it now cannot have. So a worker's state goes to the
medium or onto disk as evidence, and what it holds between two steps is the smallest thing that works.
The test is one question: *if this process is killed right now, does another copy finish the job?*

(2026-12-23: for a worker that asks a model or acts outside, the medium keeps each finished step until the message
is settled, `medium/src/progress.ts`, and the other copy goes on from there instead of from the envelope. The
question stays the same: what was only in memory is gone.)

**A storefront holding screen state in hand is fine.** A rendered page, a fan-out of SSE clients, a
throttle counter, the last artifact it drew — none of that is owed to anyone. If the process dies the
person presses reload and the next render computes it again from the journal, which is the only source
either kind is allowed to read from anyway (R5, invariant 7). Persisting it would be caching a
projection, which is how a page starts lying.

The two are not separate machinery and no manifest key selects them — a cell is a storefront by having
a `[serve]` block, and both are the same binary. The distinction is a review rule: **when one cell is
both, that is a cut, not a design** — the gathering half and the drawing half live at different speeds
and want different numbers of copies.

**R9 · "Exactly once" is exactly once WITHIN THE RETENTION WINDOW, and that is all it is.**

Delivery deduplicates on `idempotency_key`: the unique index on `(to_cell, idem_key)` refuses a second
copy of a message the wire has already seen. That memory is the row. `spool-janitor` prunes settled rows
older than `retention_days` (shipped: **14 days**), and a pruned row takes its key with it — so a message
redelivered after the window is a message the wire has never heard of, and it is applied a second time.

Nothing is broken about that; the alternative is a dedupe table that grows forever. What is dangerous is
believing the guarantee has no edge. Say it plainly:

- **inside the window** — a redelivery, a double-click, a retrying sender: refused, once and for all.
- **outside the window** — the wire's memory is gone. What protects you is the second half of invariant
  5, the **external marker on the target side**: the row in the client's CRM, the file on disk, the
  comment already on the ticket. That is the guarantee that does not expire, and it is the reason
  invariant 5 says "persisted **plus** an external marker" rather than either one alone.
- **choosing the number** — retention is not a disk-space setting. It must outlast any plausible
  redelivery: a counterparty's retry policy, a queue that was down for a weekend, a human replaying a
  week-old export. Set it from that, then check the disk.

**An action outside needs its own mark, because the wire cannot see it** (`once` on a step, 2026-12-23). The wire
knows that a message was not settled. It does not know that the letter had already gone when the process died, so it
offers the message again. A step with `once` writes a mark before it starts and its answer right after. The next
try finds the answer and uses it. A mark without an answer means that a process died in the middle; then nobody
knows, so the engine does not guess and asks a person. `cell/test/crash.test.ts` kills a worker before and after
each thing it writes and names the moments at which a person is asked; `npm run stress` does the same to a real
process. A step says itself that nothing happened by throwing: then it is tried again.

**R10 · The trust label only goes down.** Every message may carry `stemcell.trust`: `high`, `low` or
`quarantined`, with the reasons. No label means `low`. A run starts with the label of its message, a step may
lower it by what it read (`trust` in its result), and nothing raises it. What a cell emits keeps `high` only when
its manifest says `trust = "carry"` and the deployment lists it in `trust_carry` (`config/organism.json`; a list in
`out/config/organism.json` replaces it, so an empty one takes the trust back);
otherwise it leaves as `low`. So data that travelled through a file does not come out cleaner than it went in,
unless the owner vouched for that cell. The vouch counts only when the cell's folder has the
same name. A step that reads other runs (`observe`) or a model that can read files by itself (Codex) always lowers the run, and an
answer kept for replay keeps the label it was made with. The label is not signed: it stops poisoned text, not a process that
can write to the queue. An irreversible act needs a gateway at the exit as well.

## What stands where since 3.31.0

Each of these has its reason at the head of the file that is named. Here is only what holds them together.

**Services and models belong to the medium.** A worker names a tool (`executor = "tool"`, `server`, `tool`, `args`)
and holds neither the address nor the key. The owner's list of services is `out/config/connections.json`
(`medium/src/connections.ts`, spoken to over MCP by `medium/src/mcp-client.ts`), the list of models
`out/config/models.json` (`medium/src/model-list.ts`). To connect allows nothing: a tool is granted by name and to a
worker by name. A call without an answer is `closed`, `refused` or `unknown`: the first waits, the second is said to
a person, the third is never repeated by itself.

**A jailed worker asks through its parent.** In the jail there are no logins and no keys. The process outside
(`cell/src/sandbox.ts`, `medium/src/way-out.ts`) puts the question to the model or the tool and hands the answer in.
It gives the worker only what the worker's manifest names.

**Sent for later.** An emitted item may carry `after_ms`: the queue holds it until then. That is how the courier
waits before a letter leaves and how `human-inbox` reminds. A cell never receives its own output, unless it has sent
it for later; what it sends for now to nobody but itself is an error of the step.

**`name`, `domain`, `workflow`.** `name` is who works, and it is unique: the queue, the settings and the folder go by
it. `domain` is the subject a worker belongs to. `workflow` is the chain: workers that do one thing together give the
same name, across domains too. Seven workers of ours are `lead-hunt`, from the two that find an advert to the one that
sends the answer. Whoever works alone or serves everybody, like `courier`, leaves the line out. The overview page,
`npm run graph` and the `workers` tool show a chain together, in the order its messages go (`cell/src/chains.ts`).
It is for people only: messages go by `produces` and `consumes`, and nothing is routed, chosen or limited by the name.

**One story, one `trace`.** A message carries the run that caused it (`cause`) and the story it belongs to
(`trace`). When a run is over, one journal line of the kind `run` says who asked, how it ended, how long it took and
what it cost (`cell/src/run-line.ts`). The owner's report (`cell/src/view-report.ts`) and OpenTelemetry
(`cell/src/telemetry.ts`) are made from these lines, and a receipt (`cell/src/receipt.ts`) names the runs that led to it.
Nobody counts anything a second time.

**Out through one worker.** `task.comms.send_requested {to, text}` names a place, and `genome/courier` alone knows
where that is and what has to happen before. A letter's name is a hash of its words and its address, so a person's
yes is good for exactly these. With the price of a mistake given, it asks only while the chance of one, by what the
owner has corrected, refused or stopped of this writer, times that price is more than a question costs; one in
twenty is shown anyway.

**Learned code** (`cell/src/lesson.ts`, `learned.ts`, `pure.ts`, `ways.ts`). It lies with the machine's data in
`out/learned/<cell>/<step>/`, never in the worker's folder, so a release does not touch it.
- The engine holds the exam, not the worker that asks for one. Of the last 200 answers (`cases`, none older than 30 days)
  every third is kept from the writer.
- The code runs in a jail of its own without files, network, clock or chance. All that is left to it is a wrong answer.
- V8 tells which parts of the code a question went through. A part answers alone once it has been right on a real
  case, and in at least four of five (`policy.codability.wayAt`). Otherwise the model is asked.
- **The goal** (`goalOf`): `goal` percent of the last `sample` answers of the code are the model's as well, 95 of 50
  unless the owner says otherwise. The engine counts, the nurse, `step-switch`, the pages and the report all read
  the same count. The answers at the exam fill up the sample until there are enough later ones, its mistakes first.
- **The rhythm** (`every`, `tries`, in the same place): after every 20 answers of the model a try is due, until the code
  gives as many of the model's answers as the goal asks for. A try that brought nothing is a miss (`noteTry`), and with
  five of them in a row the step is `givenUp`: the engine counts them for the question of today, and what follows from it
  is the nurse's rule (`timeToWrite`) and a verdict in `stem-cell cost`.
- Code that was let on is checked against the model every third time until there are as many checks as the goal asks
  for, then one time in twenty (`policy.codability.check`). Where a step names answers that must not get lost
  (`compare.dear`), it stays at every third. Code that falls below the goal, or has lost one of those answers, goes back
  to `trying`. A goal that is higher than on the day the code was let on puts it beside the model again, and so does
  another question.
- The nurse says when it is due, `step-smith` has it written, `step-switch` asks the owner, or switches it on where
  the goal is the owner's own. The engine starts none of this by itself.

**A skill** (`cell/src/skill.ts`) is that code in one signed file, for another machine. What the giver says of it
decides nothing: the taker's machine tries it on its own answers, and after that every way through it has to prove
itself again. The key that signs is the machine's own (`cell/src/identity.ts`), the same that partners know it by.

**Doors for others stand apart from the door for the owner.** The glass door (`cell/src/glass.ts`) asks the working door
for one named page with GET, and passes nothing else on. The partners' door (`scripts/cli/partner-door.ts`) puts a signed
parcel on the queue and runs no worker. Both are processes of their own, and off until they are wanted.

**An `invoke` route answers when the run is over, unless the caller cannot wait.** With `Prefer: respond-async,
wait=7` (RFC 7240) it answers 202 after seven seconds and the run goes on. GitHub hangs up after ten.

**A gateway proves who it is, and so does the other side.** A shipped worker that opens a connection with a password
checks the certificate of whoever answers (`scripts/lint-layers.ts`, rule 7). Up to 3.30.0 the mail gateway did not.

## Replacing v2

v3 takes over when it passes the same four suites — clean room, mutations, playgrounds, seed — and not
before. Until then v2 keeps the pilot and is not migrated.

**The tests come over unchanged.** Every regression test in v2 encodes a bug that cost real money or
real hours. A test that cannot be ported without editing means the design moved, and we want to be told.
