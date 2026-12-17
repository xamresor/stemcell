# История: что каждая поломка нам объяснила

Это прежний `docs/STATUS.md` целиком, слово в слово, с 2026-08-03 по 2026-08-19. Он переехал сюда, когда
STATUS стал отвечать на три вопроса вместо тридцати: что работает, чего нет, что дальше.

Здесь не отчёт о состоянии — здесь причины. Почему порт убрали из описания работника, что нашла чистая
машина, какие шестнадцать дефектов поймали наборы проверок, какие решения дорого отменять. Если
что-то в коде выглядит странно, ответ, скорее всего, тут.

Текст инженерный и местами с жаргоном: он писался по ходу работы и переписывать его задним числом
значит потерять точность формулировок. Словарь терминов — в `docs/PLAIN.md`.

---

# Status — 2026-08-18 · **3.5.0**

**The first instance that does somebody's real work is up.** a separate test instance runs 3.5.0 with the
lead rails: `sslv-it-collect → lead-triage → lead-letter → human-inbox`, a console on 8899, a pump loop and
a due loop. It read ss.lv's live IT feeds (21 listings), judged 8 of them for $0.046, drafted one letter for
$0.066, and put a decision in front of a person with an owner and a 48-hour deadline. It has never sent
anything and cannot: no cartridge in the chain declares `external.send`.

Landing measured on a machine that already had node: **2.2 s machine, 34 m human** — against 2 h 35 m for
the first landing ever. The human half was config decisions, one refused boot gate (a grant the deployment
had not written yet) and one pin recovery.

Also new: a model port that is not an API key (`medium/src/model-cli.ts`, opt-in via `STEM_CELL_MODEL_CMD`),
and `stem-cell time` — the twin of `cost`, because "which step is slow" was unanswerable from the journal
that had the number all along.

**Open, and found by doing rather than by thinking:**
- a refused re-landing of the SAME version leaves the previous release dirty against its pin, and health
  then blocks every later landing. Recovery today is a person with `rm`. Either the unpack should be
  staged, or there should be a repair command that re-pins what is actually on disk.
- **17 of 18 genome packages have no `typecheck` script**, so `npm run check` says "typecheck clean" while
  never looking at the layer that changes most. `ticket-triage/steps/verify.ts` has three real errors.
- `StepResult.output` is required even when a step returns `needsHuman`, which is why those errors exist at
  all. Either the type should be a union or `output` optional.
- `stem-cell inbox` shows needs_human runs but not the DECISION store, so a waiting decision is invisible
  from the CLI while the page shows it.

---

# Status — 2026-08-03 · **3.4.0**

v3 has passed the rule written down before it was built (`docs/LAYERS.md` §Replacing v2): the same four
suites, and not before. All four pass — and a fifth was added because five failure modes had been reasoned
about carefully and run zero times.

**Every suite in the table below was re-run on 2026-08-03, after the cells were cut.** That matters: four
cells became eight, and two of the numbers in that table would otherwise have been describing yesterday's
tree. The clean room went red twice before it went green, both times on the instruments rather than the
organism, and both are written up under "What the clean room found".

It is not yet the thing running a client's work. v2 keeps the pilot until v3 has run one — a suite says
the organism is sound, and only a month of somebody's real work says it is trusted.

| | |
|---|---|
| tests | 327, nineteen packages, green |
| mutation suite | 11 of 11 refused, signed (`npm run mutations`) |
| clean room | 13 of 13, 9 pending — landed into a bare node box, re-run after the cuts |
| playgrounds | 4 of 4 clean, no cross-talk (`npm run playgrounds`) |
| stress | 5 of 5 — the fifth suite, what happens when the MACHINE misbehaves (`npm run stress`) |
| typecheck | clean, `exactOptionalPropertyTypes` on |
| layer gate | green — nothing reaches upward, no cell carries code |
| landing | signed, verified, health-gated, rolled back on red, pinned — **4.0 s machine, 2 h 35 m real** |
| cells | **17** — four cut in two on 2026-08-02 (LAYERS R8) |

## Done

**Medium.** Ports plus implementations: SQLite spool, a delivery with no bus at all, file and memory
journals, the budget ledger, a real clock and one a test owns. Both deliveries pass the same contract
suite — the honest way to claim they are indistinguishable.

**Cell.** A2A+ envelope, manifest with declarations, four config layers, the step engine
(`ai · code · replay · shadow` + workers), evidence-wins, the budget lease, trouble codes with
pending→confirmed, canary and quarantine, run records, the contact rule, journal projections,
declarative health, the pulse, the landing contract and the pin.

Three things that were code inside cells are declarations now, and each one removed a whole archetype's
worth of plumbing:
- **the window** — `[serve]` with five route kinds (artifact · static · render · invoke · emit). Six cells
  each carried a small web server in v2. A POST is an envelope through the queue, not a private door.
  **And no cell owns a port:** the organism opens ONE door (`STEM_CELL_CONSOLE_PORT`, default 8899) and
  mounts every window at `/cell/<name>/`. `/_cells` is what is actually mounted — the first honest answer
  to "which cells are running", where a registry only ever said what was declared.
- **housekeeping** — `executor = "maintain"` with an action from a closed catalogue. spool-janitor is now
  a manifest and nothing else.
- **reading the organism** — `executor = "observe"` with a view from a closed catalogue. An observer gets
  a projection as data and never learns where the journal lives.

**Genome.** Seventeen cells, and none of them carries a line of plumbing:
- `day-collect` + `day-brief` — the Google rail and the brief, two verbs and two cells since 2026-08-02.
  `day-collect` is a Python worker against read-only Google: zero LLM, no budget, and — the prize of the
  cut — **no declared effect at all**, because `corpus.egress` belongs to the step that hands fragments
  of a mailbox to a model, and that step is in the other cell. `day-brief` is a cheap model plus a
  verifier that refuses a brief claiming meetings the calendar did not return.
  While they were one cell, a Google outage burned the retry budget of a step that had not run, and a
  model failure re-fetched the mailbox — a second egress of somebody's private mail for a step that had
  already succeeded.
- `spool-janitor` — a manifest with no code at all.
- `task-intake` — a prompt and one pure router, which never blindly trusts the model.
- `human-inbox` — what the organism is waiting for a person, in two kinds it deliberately keeps apart:
  a **needs_human** run (a cell is stuck; nobody is named, and it closes by itself when a later ok run
  succeeds) and a **decision** (somebody must choose, from named options, by a date, and it is one
  person's job). The decisions live in a store, which is not the `replies.jsonl` mistake — a reply is an
  envelope the wire already keeps, while whether a decision has been answered exists nowhere else.
  It is also where the organism's only imperative enters: see the self-healing loop below.
- `dashboard` — the console, with a nav that is a projection of the manifests.
- `office` — the same journal drawn as a pixel-art office. No event, no animation. Asked whether it
  should be cut in two, and deliberately left whole — the reasoning is in its manifest.
- `crm-gather` + `crm-view` — reading the картотека and drawing it, two cells since 2026-08-02. v2's
  tests came over unedited a second time, which is the claim §Replacing v2 makes.
- `doc-search` — a search console over the qmd collection: how is the index, what matches this, show me
  that passage. Three questions, one workflow.
- `code-graph` + `code-graph-query` — the map of the codebase, and questions about it, at their two very
  different speeds. The interactive map is served straight off graphify's output directory through layer
  2's one traversal guard.
- `telegram-gateway` — the only cell that speaks Telegram, in both directions, driven by the envelope's
  type rather than by a loop of its own.
- `jira-spec-drafter` — four planning documents grounded in a Jira issue, a knowledge base and a
  read-only code territory, and a deterministic verifier that refuses a draft full of stubs.
- `ticket-triage` — a spec from a one-line complaint, with "this ticket is unclear" as a field on disk
  that a verifier reads rather than a claim a model makes.
- `nurse` — she looks at the organism and says what she sees, and does nothing about it. Every type she
  produces is a fact; hysteresis and the episode latch came over with their thirteen tests.
- `cell-smith` — the cell that builds cells, ported last on purpose: its draft prompt teaches the NEW
  shape, and its verifier refuses any draft carrying code outside `steps/`. Without that, the forge would
  reintroduce v2's plumbing one cartridge at a time.

**Deliberately not ported:** the per-cell status window (`/cell/<name>`). One cell, one workflow, one
page — and the office's desk click, which used to open it, now opens the console instead.

**Tools.** `stem-cell` (health · tick · run · pump · console · serve · inbox · codes · cost · trust),
`pack`, `land`, `landlog`, `gen-catalog`, `graph`, `lint-layers`.

**The landing stopwatch.** Machine stages are timed by `land.ts`; the human ones — thinking, planning,
negotiating, waiting, preparation — are typed in, because they dominate a first landing and no script can
see them. The report puts the slowest stage on top and treats that list as a work queue: on this
workstation it is `thinking` at 1 h 35 m, not `install` at 2.6 s.

**Doubt.** The mutation suite: eleven damaged packages, every one refused, and it earns its keep
immediately by finding two holes in the thing it was aimed at.
- `health` never checked the registry against the manifests, so a renamed cell passed every probe while
  nothing would be delivered to it. Now `registryDrift` runs before the per-cell checks.
- `health` wired no model on purpose, but `needs = ["model"]` is a presence check, so a cell with one AI
  step could never be healthy anywhere. The port is now present and refuses to be called.

The clean room, landing a signed package into a bare node box, found three more — and two of them were
in the instruments, which is what a clean room is for:
- **the release could not run itself.** `commands.install` omitted dev dependencies, and everything that
  answers for a release is one: `tsx` to run the sources at all, `tsc`, the test runner. On the
  workstation `npx tsx` silently borrowed the checkout's.
- **a test was judging the machine.** `day-collect`'s end-to-end test needs `python3`; a bare node image
  has none. It skips with the reason now, and the requirement went into `requires.runtime` so a target
  reads it before landing.
- **`tick` was silent when nobody listened.** A type no cell consumes exited 0 — a renamed wire or a
  typo in a cron line, invisible. It exits 3 and says so.

**What the clean room found this time** (2026-08-03, after four cells were cut in two). Both findings were
in the instruments, and one of them was the room catching itself:
- **the artifact shipped the harness's own records.** `cleanroom.sh run` creates `attempts/NNN/run.log`, tees
  the whole run into it, and then packs the tree — so the package carried a hash of a file the same run was
  still writing, and verification refused it as "modified". It was not modified in transit; it was modified
  by us, a moment after we hashed it. Twenty files were shipping this way, each a log of a previous landing
  or a playground instance's own state. `pack.ts` now excludes the three harness record directories by PATH,
  not by name, so nothing else called `attempts` or `instances` vanishes from an artifact by accident.
- **a cut cell inherits its parent's environment needs, and the disable list did not know.**
  `code-graph-query` wants `graphify` and a graph file, in a box that has neither, and it was not in the
  clean room's target-local config. The room was right; the list was stale — a note in `cleanroom.sh` now
  says to ask that question whenever a cell is split. And `accept.sh` still asserted that `task.brief.due`
  reaches `day-brief`; after the cut it reaches `day-collect`, which is the correct half for a clock to
  wake. That check names its consumer ON PURPOSE: one asking "did somebody get it" would have stayed green
  straight through a rewiring, which is the whole thing it exists to catch.

Porting the cells found three more, and all three were in layer 2:
- **a budget refusal was recorded as a failure.** The step engine caught it before the runtime could see
  it, so "anabiosis, not overdraft" quietly became: attempt consumed, trouble code raised, message on its
  way to the dead letters. Found by porting v2's own test for that invariant.
- **"nothing to send" was not sayable.** A cell with one produced type emits the last step's output by
  default, so a gateway that had just sent a chat reply had its send-receipt published as an INBOUND chat
  message. An empty `emit` list is a decision now.
- **a step could not know which inlet it came through.** The first port of task-intake guessed from the
  payload's shape and mistook a person's reply for a chat message, which let the wire's dedupe swallow a
  deliberate restart. `ctx.type` is given, not inferred.

## Not done, in order

1. ~~**The four suites**~~ — all four are ported. mutations 11/11 · clean room 13/13 (9 pending) ·
   playgrounds 4/4 with no cross-talk · seed, which is opt-in because it spends real money and is graded
   from disk rather than from the agent's own report.
2. ~~**Thirteen cells,** in five batches.~~ **All fourteen are over.** Each port also tests the claim: a cell still needing code
   outside its genome means layer 2 is missing something. The six that serve a window are no longer
   blocked — `[serve]` is in.
   - ~~the plain ones: `spool-janitor`, `task-intake`~~ — done
   - ~~the ones with a window: `human-inbox`, `office`, `dashboard`, `crm-view`~~ — done
   - ~~the readers, over an external index: `doc-search`, `code-graph`~~ — done
   - ~~the gateways: `telegram-gateway`, `jira-spec-drafter`, `ticket-triage`~~ — done
   - ~~`nurse`, then `cell-smith` last~~ — done. The division was settled 2026-08-01 (Romans): **the nurse only
     issues verdicts and never acts; the smith is the one thing that touches the genome — it creates,
     cuts and reassembles.** Two consequences, both cheap to get wrong:
     - The nurse's types are then FACTS, not imperatives: `complexity_exceeded`, not
       `differentiation_requested`. A cell that names an action it does not perform is a cell that will
       one day be believed.
     - The smith stays ONE workflow (survey → forge → verify) with the operation as a field, and
       `ctx.type` telling it whether a person asked or the organism did — the same mechanism
       telegram-gateway uses for its two directions. Three verifications, one gate.
     - A CUT is a migration, not a file being written, and layer 2 can check it: the new cells'
       `consumes[]` and `produces[]` must together cover the old cell's exactly, and the old cell's
       backlog must be zero before it is retired. Otherwise envelopes in flight land nowhere — the same
       silent break as a stale registry. Also why the nurse re-reads the registry on mtime: a cut
       rewrites the roster underneath her.
3. ~~**The cost loop's reports.**~~ In: `stem-cell cost` judges every step it has seen — `codable ·
   not-codable · unknown · already-code` — and `stem-cell trust <cell>/<step>` clears a de-optimized one,
   which stays a HUMAN act on purpose. The discipline is one word: a merely STABLE step has not earned
   "codable". Stability is candidacy, a clean shadow window is proof, and absence of evidence is
   `unknown` — never a no.
4. ~~**The landing log.**~~ In: `land.ts` stamps every machine stage, `npm run landlog` reports them and
   takes the human half by hand. Measured on this workstation: **4.0 s of machine time, 2 h 35 m real**
   once thinking and negotiating were entered — and a landing whose human half nobody typed in says so
   instead of quoting the machine's number as the answer.

## The three bottlenecks, measured and then closed (2026-08-02)

1. ~~**Every projection read the whole journal.**~~ The journal is a SQLite store now, and the port grew
   two optional filters (`since`, `limit`) that projections actually use. Same contract, three
   implementations, one suite: **organism view over 100k events went 1882 ms → 393 ms**, and over 10k,
   153 ms → 27 ms. Nothing was deleted — the corpus every stability and codability number is computed
   from is intact, and an instance that had `events.jsonl` carries it over on first start.
   Writing the shared suite immediately found the two implementations disagreeing: `limit: 0` returned
   EVERYTHING from the file journal, because `slice(-0)` is `slice(0)`.
2. ~~**A poll was a run, and every run wrote a file.**~~ `max_age_ms` on a render route: a reload is a
   READ, and only a stale artifact is work — applied only when the request carries no query, because a
   question with parameters is a new question. The office's 5 s poll now costs at most one run per 30 s
   however many tabs are open, its ceiling went back to 600, and a watch interval does nothing at all
   while nobody is listening.
3. ~~**One process, one event loop.**~~ Not solved but disarmed by the same change: `code-graph` parses
   its 6 MB graph at most once per ten seconds instead of once per request. Separate processes remain the
   real answer, and the door was built so that they need no manifest to change.

**Also found while measuring:** two renders inside the same millisecond built the same idempotency key, so
the wire refused the second as already-seen and a person reloading a busy page got a meaningless 503. A
served run's key now carries a counter.

## Open, decided 2026-08-02

- ~~**A proper scheduler is needed.**~~ Done 2026-08-02, on the third design.
  - Attempt 1 was one `task.ops.tick` that everybody consumed — a type meaning "something happened
    somewhere", which is how ONE envelope woke eight cells including a Telegram poll.
  - Attempt 2, ticks typed by CADENCE, was **rejected by Romans** and he was right: a cadence is a fact
    about a DEPLOYMENT, so putting it in `consumes[]` bakes a schedule into a signed, pinned cartridge —
    the port mistake for the third time. And a type should name WHAT happened, never how often.
  - What shipped: types name OCCASIONS (`task.ops.retention_due`, `task.comms.poll_due`,
    `task.ops.sweep_due`, `task.brief.due`), and `config/schedule.json` — overridable per instance — maps a
    time to an occasion. `stem-cell due` is called once a minute by a timer, and every emission is keyed by
    its time bucket, so a daily occasion asked for 1440 times is accepted once. No daemon, no state file: a
    scheduler that has to remember is a scheduler that can forget.
  - And **every page stopped consuming anything at all.** A page is not woken by the wire — its snapshot is
    the door opening, its render is somebody asking, its watch interval is the door's. The door runs them
    with a reserved `serve.self` type that no manifest may consume and nothing fans out, so R1 still holds:
    one way in, with a record, a budget and a throttle.
- ~~**The office roster is still a `render` route.**~~ Done: it is an `artifact` refreshed on a 15 s watch
  interval, so a poll reads a file and never runs a workflow — and the door skips the interval entirely
  while nobody is listening, so an empty room costs nothing.
- ~~**A window's port cannot be moved by the target.**~~ Fixed by removing ports from cartridges
  altogether (2026-08-02). A port was a machine's fact inside a signed, pinned manifest; now there is one
  door, one environment variable, and cells mount at `/cell/<name>/`. Nineteen places carried a port or a
  host — twelve declarations and seven cross-page URLs in configs — and all nineteen are gone: every link
  in every page is relative. The nav is a projection of what was MOUNTED, so a tab cannot open a page
  nobody serves, which is v2's dead-tab bug made structurally impossible. When cells become separate
  processes the same door proxies to unix sockets and no manifest changes, because none mentions a port.
- ~~**A landed release starts no windows.**~~ Done 2026-08-02: `scripts/systemd/` has user units — the
  console (which is where `STEM_CELL_CONSOLE_PORT` lives and the only place any port is named), the pump,
  and a timer that calls `stem-cell due` once a minute. User units on purpose: no root, nothing outside the
  instance the landing already created. Process supervision stays the DEPLOYMENT's, which is why it is a
  directory of units and not a second `commands.start`.
- **Dangling produced types are NOT a defect** (Romans, 2026-08-02): `task.brief.ready`,
  `task.uat.spec_drafted`, `task.triage.spec_drafted` and `task.ops.spool_pruned` reach nobody because the
  cells that would read them are not built yet. The map keeps saying so; that is its job.

~~**Cells as separate processes — one process per COPY.**~~ **Built 2026-08-02.** If a cell is running
twice, that is two processes. Parallelism is mitosis, which is why `concurrency` must be 1 in every manifest.

**And copies exist for WORK. A page is not throughput, so copy 1 mounts the window and the rest only work the
queue** (Romans, 2026-08-02). That one sentence settles two measured problems at once: `cellOut` is shared per
cell name and the drawing steps write with a plain `writeFileSync`, so two copies drawing one page could tear
the file; and the `max_age_ms` cache lives in a process, so N copies would mean N caches and up to N runs per
interval. Neither question exists if only one copy serves. It also simplifies the socket: **one socket per
cell** (`out/sockets/<cell>.sock`), not per copy, because only one copy ever listens.

**What shipped.** `stem-cell cell <name>[:copy]` is one cell in one process: it works the queue, and copy 1
also serves its window on a unix socket at `out/sockets/<cell>.sock` (0600 — strictly more private than the
loopback port it replaces). `stem-cell door` proxies `/cell/<name>/…` to whatever is listening and owns
nothing itself; `stem-cell console` keeps the everything-in-one-process shape for a workstation and for
development. Both are the same addresses, so nothing a person or a page knows changes between them.
`scripts/systemd/` has the template unit (`stem-cell-cell@task-intake:2`), the door and a target.

And **no manifest changed for any of it** — which was the point of taking the ports out first.

The rest, as designed and now as tested:
- WORK needs no routing at all — every copy claims from the same spool, and the lease already makes that safe.
  `medium/src/spool.ts` has carried `PRAGMA busy_timeout` with the comment "several copies of a cell share
  this file (mitosis)" since v2, and all three stores are WAL. A crashed copy returns its claim when its
  lease expires; nothing new is needed for that.
- `/_cells` and health report COPIES. "dashboard is up" stops being a true sentence — up twice and up not at
  all are different things.
- the registry still lists cell TYPES: a copy is not a new cell, and nothing about the contact rule changes.
- the pin is unaffected: sockets live under `out/`, which `walkRelease` skips.

**Done 2026-08-02, in the same pass:**
- **Recon split into shape and content** — the gate. `shape_only = true` on an ai step, redaction in layer 2
  at the prompt boundary, counts in the journal so it is auditable. `cell-smith` has it on, which is what
  makes forging on somebody else's machine a switch somebody can now consider rather than a rule on paper.
- **The pin sees files that APPEARED.** It walked only what it had listed, so a file written after the
  landing was invisible to it — measured, then fixed. An appearance is not automatically wrong: a cell
  forged here is legitimate, and the difference is provenance, so
- **the instance signing key** exists too. A local forge records `out/forged.json` — path → signature by the
  INSTANCE's own key, never ours, because signing somebody else's work with our key is a lie about where it
  came from. Vouched-for files are reported; unvouched ones are drift with a name.

**Done 2026-08-02, later the same day:**
- **Offline vendoring.** A closed contour is the normal case for these clients — the machine holds their data
  precisely because it does not talk to the internet — and every landing so far quietly needed a registry.
  `npm run vendor` fills `vendor/npm-cache`, `--check` proves it by doing an install with `--offline` (which
  forbids npm from touching the network, so a missing package fails the check rather than the client's first
  landing), and `pack --vendor` ships it. Deliberately opt-in: 286 KB becomes 15 MB, and a cache is built for
  ONE platform.
- **A lock on the routes that act**, which is not SSO and not RBAC. The door binds 127.0.0.1, but every
  local user and service on a client's server can reach loopback, so `STEM_CELL_CONSOLE_TOKEN` — in the
  environment, because a token in a config file breaks invariant 8 — makes `emit` and `invoke` require it
  while the read-only pages stay open.
  **Closed is the default** (2026-08-02): no token used to mean "serve the acting routes to anyone on
  loopback", which is the state of every fresh landing and the exact inversion of invariant 10. Now no
  token means 403 on `emit`/`invoke`, and a one-owner workstation opens them by saying so —
  `STEM_CELL_CONSOLE_OPEN=1`. `/_health` reports the posture as `actions: token|open|closed`, so an
  operator does not have to try a route to find out which of the three they are in.

- **Metrics somebody else's monitoring can read** (2026-08-02). `/_metrics` on both doors, Prometheus
  text exposition, computed from the ports the console already reads: backlog and dead letters per cell,
  runs in the last hour against the cell's own ceiling, work waiting on a person, the last journal
  timestamp per cell, and the budget as limit / spent / **remaining** — because anabiosis is what
  remaining reaching zero means, and a graph of spending does not say when that is.
  Deliberately **not OTLP**: it would mean a dependency, an exporter and a collector, against a shipping
  story of one signed tarball with no network at landing. A collector that wants OTLP scrapes this with
  its prometheus receiver and nothing here changes. The endpoint is read-only and sits with the pages
  rather than behind the action token; a scrape is a read, and it starts no runs (tested).

- **The engine stopped holding opinions** (2026-08-02). Five numbers were written into layer 2 —
  `window = 10`, `minRuns = 3`, `stableAt = 1`, `confirmAfter = 2`, `INBOX_WINDOW_DAYS = 90` — each as
  a harmless-looking `?? n` inside the module that used it. They are business decisions: how much
  evidence earns a promotion, how many divergences make a fault, how long a page keeps chasing a
  person. A deployment that disagreed had to edit our code, and "why is this ten" answered itself with
  "because it always was".
  They are `Policy` now (`cell/src/config.ts`, `DEFAULT_POLICY`), read once at boot from
  `config/organism.json` → `policy`, overridable by the target's `out/config/organism.json`, and
  **required parameters** rather than optional ones — an optional threshold with a default is the same
  hard-coded number in a parameter's clothes.
  `cell/src/maturation.ts` went further and left the engine entirely: "a clean window of ten, and the
  saving must beat the build cost over three months" is the **nurse's** opinion about an investment, so
  it is `genome/nurse/steps/maturation.ts` and its thresholds are in her `config.json`. It takes DATA,
  not a journal — a cell may not reach for a port (invariant 7), so layer 2 now measures the shadow
  window into the `organism` observation and the nurse judges it. **Measuring and deciding are
  different jobs and they finally live in different layers.**
  The tightening this exposed: the nurse used to call a step `codable` on STABILITY alone, which says
  the step keeps giving the same answer, not that anybody's code reproduced it. With a
  `promotionWindow` configured, only a clean shadow window earns the word; without one she falls back
  to stability and the advisory says so in as many words.
  What did **not** move: the closed catalogue of observation views. A threshold is an opinion about
  someone else's business; that list is a statement of what layer 2 has implemented, and opening it
  would mean a cell naming a view that does not exist and finding out mid-run.

- **Four cells cut in two, one left whole, and the self-healing loop closed** (2026-08-02). LAYERS **R8**
  names the two kinds — a **worker** (moves the world; state in hand is a smell) and a **storefront**
  (draws a screen; state in hand is what a screen is) — and says one cell being both is a cut waiting
  to be made. Four were:
  - `code-graph` → **`code-graph-query`**. Every `/query` re-parsed a 6 MB graph to rebuild an overview
    the answer never used, and every question re-rendered a map nobody asked to see.
  - `day-brief` → **`day-collect`**. A Google outage burned the retry budget of a step that had not
    run; a model failure re-fetched the mailbox, egressing somebody's private mail a second time for a
    step that had already succeeded. The rail now declares **no effect at all**.
  - `crm-view` → **`crm-gather`**. Every page reload re-read every card on disk; `max_age_ms` was a
    plaster. The shape they agree on is `contracts/crm.ts`, type-only, so no code crosses a genome.
  - `human-inbox` grew into a storefront with a **store of hanging decisions** — each with an OWNER and
    a DEADLINE. That store is not the `replies.jsonl` mistake: a reply is an envelope the wire already
    keeps, while whether a decision has been answered exists nowhere else.
  - `office` was **asked and left whole**, and the reason is in its manifest so the question is not
    re-opened on a line count: its 548 lines are pixel art (96 literal `px()` calls), `renderOffice()`
    takes no state, and the only data work is forty lines of re-shaping. Size is not the test; two
    verbs at two speeds is.

  **The loop:** the nurse now reports a cell waiting for a type nobody announces (`task.ops.wiring_broken`
  — computable from the manifests, and the one unambiguous wiring fault); `human-inbox` turns it into a
  decision with an owner and a deadline; a person chooses; and **only the option they signed** becomes
  `task.cell.build_requested` for `cell-smith`. That type is the organism's only imperative and only
  `human-inbox` declares it, so **the visa is structural**: there is no path from a finding to a forge
  that skips a person. A missed deadline is announced loudly and authorises nothing — treating silence
  as consent is how an automated loop does something nobody agreed to.

  Two false positives fell out and were fixed in both places that had them: a scheduled occasion is
  announced by `config/schedule.json` and by no cell, so the nurse and `npm run graph` both counted the
  schedule's types as broken wires — including `task.ops.sweep_due`, the type that wakes her. `graph.ts`
  went from seven "sits idle forever" warnings to two, and both of those are real external entry points.

**Deliberately not started, and honestly:**
- **SSO / RBAC.** Not built, and building it now would be building for a team that does not exist: there is
  one owner, who is also the operator. What exists instead is the lock above, which covers the real risk on a
  shared machine at about one percent of the cost. The trigger to revisit is a second person who should see
  some pages and not others — at that point roles are a real requirement rather than a guess about one.
- Nothing else. The open list is empty; what remains is the pilot, which is somebody's month of real work
  rather than a piece of code.

## Decisions expensive to reverse

- The envelope **is** an A2A task, not a projection: their shape, our routing, our version pin.
- **One way in.** No second path to keep in sync and none to slip past the rules through.
- **Emission follows the manifest.** One declared type takes the last step's output; several require the
  step to name one; an undeclared type throws.
- **The effect allowlist lives in the organism layer.** A cartridge that can grant itself the right to
  send mail is the app-store permission problem with extra steps.
- **Configuration is read before the gates**, so a cartridge switched off here ships without needing
  grants, and the grant is demanded when someone enables it.
- **A signature is a label, not a lock**; the pin catches accidents, not adversaries.
