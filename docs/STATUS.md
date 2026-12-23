# What works, what does not, and what comes next — 2026-12-23 · 3.30.0

This file answers three questions and nothing else: what already works, what is still missing, and in what
order it gets done. The whole design is in `docs/PLAIN.md`; why it is that way is in `docs/LAYERS.md`; what
each failure taught us is in `docs/HISTORY.md` (Russian). The older Russian status page of 2026-08-20 is kept
as `docs/STATUS.ru.md`.

## In short

| | |
|---|---|
| workers | 35 |
| tests | 803, green |
| check suites | five: broken parcels, a clean machine, four other businesses, load, first install |
| type check | all three levels plus the tools |
| real work | since autumn 2026 one install reads job-board listings, judges them and drafts replies for the owner |

## What already works

**The machine's household.** A message queue on SQLite and a second one in memory for tests; a journal in a
file and in a database; a wallet with a limit per run, per day and in total; a clock that belongs to the test in
tests; access to the model through a local program, with no keys, or to a model on this machine (Ollama). Both
queues pass the same set of tests. Without that, "they are interchangeable" would be a promise and not a fact.

**The shared part of a worker.** Take a message, check permissions, hold the money, call the steps, check the
result against the files on disk, record the run, announce the event. Also: a step's precondition (a step with
no work is not called), trouble codes, quarantine, pages, a schedule.

**A crash, and a model that does not answer.** A worker killed at any write goes on from the last step it
finished. A paid answer is bought again only when the kill came between getting it and writing it down. An action
marked `once` is not repeated, and a person is asked when nobody can tell whether it happened. Tried with 30
real kills, not with a power cut. A spent plan or a dead login makes the work wait; that was tried with a stand-in
for the model's service, not yet with a plan that really ran out.

**What the owner says.** `stem-cell correct` gives a worker's model a standing instruction, and `stem-cell rehearse`
tries new code on the model's earlier answers. Both are new; no step of a live install has gone from model to code yet.

**Thirty-five workers,** and none of them carries shared plumbing. Among them: reading mail and a morning
brief; turning a complaint into a task statement; search over documents and questions to a code map; a card
file; a Telegram gateway; a nurse that watches and reports; a smith that builds new workers; the lead rail:
listings, a verdict, a draft letter, the owner's button; a page of every run.

**Trust labels.** Every message carries a label that only goes down; without one it is low. `examples/aegis` runs a
payment through it with the real Aegis and a made-up bank: 22 checks and nine tests of the gate alone, crashes among them, 2026-12-22. It has not run with a real bank or
a live index yet.

**Workers of this machine.** `<instance>/genome/` holds the workers that are not ours; the engine reads it next to the
shipped `genome/`, and `stem-cell check` tests it. The process jail was tried with that folder as a link to a repository
elsewhere, 2026-12-22. Not tried: `cell-smith` drafting into it with a live model.

**Install.** One signed parcel, no internet needed. The release folder is named after its content, so one
version with different content is two folders and not an overwrite. A health check runs before the switch and
after it; red after the switch means a rollback. After the install the file fingerprints are remembered, and
manual edits show up later. Measured on the first install: 4 seconds of machine time, 2 h 35 min of human
time.

**Reports.** Every run of every worker on one page (the Runs tab), and the same answers for an agent over MCP
(`stem-cell mcp`, read-only). Where the money goes (`cost`), where the seconds go (`time`), what waits for a person (`inbox`),
which faults stand (`codes`). All four read the same journal, so none of them can flatter.

## What is missing, by decision and not by oversight

- **Roles and access control.** One owner, who is also the operator. Pages that act are locked: without a
  token they refuse. Roles come when a second person needs to see a part and not the whole.
- **Spreading across several machines.** Copies of one worker: yes. A cluster: no.
- **Ready adapters** to other systems. Each adapter is a separate worker that has to be written. Today there
  are three: mail, Telegram and one job board.
- **Automatic repair of the wiring.** A worker that nobody brings work to stands idle, and that is a lawful
  state. Only a person can ask for the missing sender to be built.

## What comes next, in order

1. **A real install on an unfamiliar machine.** Everything measured so far was measured where the tools were
   already in place. The goal is under 30 minutes of human time against 2 h 35 min of the first install.
2. **A month of work for someone real.** Count two things: how many times it got up by itself and how many
   times a person was needed. The check suites say it is sound; a month makes it trusted.
3. **A public demo:** a separate throwaway install, a synthetic world, a quota per visitor and a daily
   spending cap.

## What the failures taught us

The list is short. Each line cost time, and each ended in a gate and not in a patch.

- **A layer that is not checked is not "probably fine". It is unknown.** Two levels turned out rotten on the
  day they got a type check: 31 errors in ten worker folders, and two tool commands that crashed on first run.
- **A contract that makes the right thing impossible gets broken quietly and everywhere.** The rule "a step
  must return a result" made the honest form "I could not, here is why" a type error, and ten workers wrote
  it anyway.
- **A field that exists and means nothing is worse than a missing one:** it passes every check. Hence the
  rule to say what kind of text was received, and to raise a trouble code where "nothing new" used to be.
- **An install that switched the link and restarted nobody is an install on paper only.**
- **A batch that did not fit must be named out loud.** What is put aside silently gets lost.
- **Strictness about format teaches a person to fight the tool. Strictness about content is the reason to
  keep it.**
