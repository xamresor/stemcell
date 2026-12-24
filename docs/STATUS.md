# What works, what does not, and what comes next — 2026-12-24 · 3.34.1

This file answers three questions and nothing else: what already works, what is still missing, and in what order it
gets done. How to use it is in `docs/GUIDE.md`; the whole design is in `docs/PLAIN.md`; why it is that way is in
`docs/LAYERS.md`; what each failure taught us is in `docs/HISTORY.md` (Russian). The older Russian status page of
2026-08-20 is kept as `docs/STATUS.ru.md`.

## In short

| | |
|---|---|
| workers | 42 |
| tests | 1201, green |
| check suites | five: broken parcels, a clean machine, four other businesses, load, first install |
| type check | all three levels plus the tools |
| real work | since autumn 2026 one install reads job-board listings, judges them and drafts replies for the owner |

## What already works

**The machine's household.** A message queue on SQLite and a second one in memory for tests; a journal in a
file and in a database; a wallet with a limit per run, per day and in total; a clock that belongs to the test in
tests; one list of models: Claude Code and Codex with the login they have, a model on this machine (Ollama), and any
service that asks and answers the way OpenAI's does. Both
queues pass the same set of tests. Without that, "they are interchangeable" would be a promise and not a fact.

**The shared part of a worker.** Take a message, check permissions, hold the money, call the steps, check the
result against the files on disk, record the run, announce the event. Also: a step's precondition (a step with
no work is not called), trouble codes, quarantine, pages, a schedule.

**A crash, and a model that does not answer.** A worker killed at any write goes on from the last step it
finished. A paid answer is bought again only when the kill came between getting it and writing it down. An action
marked `once` is not repeated, and a person is asked when nobody can tell whether it happened. Tried with 30
real kills, not with a power cut. A spent plan or a dead login makes the work wait; that was tried with a stand-in
for the model's service, not yet with a plan that really ran out.

**From a model to code.** A step's code is written by a model from its own past answers, examined on answers that
were kept from the writer, and answers only on the ways through it that have proved themselves. On the kept answers
of a live install, code that Claude Sonnet wrote answered 63 of 203 later letters rightly, was wrong in 6, and left
the rest to the model. Then the whole round was run on 209 past letters of that install, in their order, with the
four real workers and a try after every 20 answers. With the shipped goal, 95 of 50, nine tries did not get there.
After five in a row without gain the step was marked: its code was right in 31 of 32, but sure in one letter of six,
and the model had answered them all. With 95 of 20 code gave 68 answers by itself, 9 of them wrong, and was taken
back at letter 205. With code from earlier rounds, drawn four ways, 95 of 50 was reached each time, at letter 174 to
207. No step that runs for real has gone over to code yet. On a copy of that install Codex wrote the code as well,
twice, in about seven minutes each: 6 of 26 exam answers right and none wrong, then 8 right and one wrong, the rest
left to the model. Until 3.33.0 it could not: the call was cut off after three minutes, a "not sure" inside a list
counted as a mistake, and a rough draft written by hand held the place. Code learned on one job board knew 8 of the
32 answers on another one, none of them wrong; the goal was 26. Code from that board's own first 16 answers gave 6
to 8 of the next 16.

The journal of that install still held 160 past answers, and on 2026-12-24 they were brought back as examples. More
examples alone changed nothing: the code settled 18 of 60 exam answers, 2 of them wrong. Told that "nothing here is
wanted" is a rule too, it settled 48 and threw away four of the seven orders among them. With a wide net before that last
rule two writers gave 32 and 34 of 60, one wrong each, and lost no order. The better one has run beside the model on that
install since that day. It has not been let on yet: 34 of the 50 answers that the goal asks for are there.

**What the owner says.** `stem-cell correct` gives a worker's model a standing instruction, `stem-cell rehearse` tries new
code on the model's earlier answers, and `stem-cell measure` puts the same questions to every model on the list.

**Letters and services.** One worker takes letters out and knows the addresses. A letter that nobody vouches for is
shown to a person whole, and what has left has a receipt. Outside services are connected once for all, over MCP.
Tried with a real mail server (Dovecot, in a container), with a Telegram bot whose buttons were pressed by a
stand-in. Of the ten services that are known by name, six were started here with made-up keys and showed their tools:
GitHub, Google, Notion, Jira, a mailbox and a folder. No real account has been connected yet.

**A pupil.** `apprentice` watches what the owner does with letters, proves on last year that it would have done the
same, and then asks for one habit at a time. Tried on a mail server with 588 made-up letters. A real mailbox that a
person sorts by hand has not been tried.

**Forty-two workers,** and none of them carries shared plumbing. Among them: reading mail and a morning brief;
turning a complaint into a task statement; search over documents and questions to a code map; a card file; a
Telegram gateway; a nurse that watches and reports; a smith that builds new workers and another one that has code
written for a step; the lead rail: listings, a verdict, a draft letter, the owner's button; a page of every run; a
report to the owner.

**Trust labels.** Every message carries a label that only goes down; without one it is low. `examples/aegis` runs a
payment through it with the real Aegis and a made-up bank: 22 checks and nine tests of the gate alone, crashes among them, 2026-12-22. It has not run with a real bank or
a live index yet.

**Workers of this machine.** `<instance>/genome/` holds the workers that are not ours; the engine reads it next to the
shipped `genome/`, and `stem-cell check` tests it. The process jail was tried with that folder as a link to a repository
elsewhere, 2026-12-22. On 2026-12-23 `cell-smith` had Claude Sonnet write a worker into it, inside the jail: 67 seconds,
35 cents, no line changed by hand, and its first reminder about an unpaid invoice came to the owner as a question.

**Install.** One command, without root: 26 seconds on a bare Ubuntu 24.04, 6 for the next version. The parcel is
signed. A few libraries come from npm, or inside the parcel for a machine without internet (`pack --vendor`). The
release folder is named after its content, so one version with different content is two folders and not an
overwrite. A health check runs before the switch and after it; red after the switch means a rollback. After the
install the file fingerprints are remembered, and manual edits show up later. The first install of all took 4
seconds of machine time and 2 h 35 min of human time.

**A copy, and a new home.** The whole install in one file under a password: 2.4 seconds and 18 MB for a machine that
has worked since autumn, and 2.8 seconds to bring it up again elsewhere. Moving onto a machine that is already
running was tried too.

**Reports.** Every run of every worker on one page (the Runs tab), and the same answers for an agent over MCP
(`stem-cell mcp`, read-only). What was done and what it cost goes to the owner once a week or once a day (`report`).
Where the money goes (`cost`), where the seconds go (`time`), what waits for a person (`inbox`), which faults stand
(`codes`), what has left (`receipts`). All of them read the same journal, so none of them can flatter. The same runs
go to OpenTelemetry when it is switched on; looked at in Jaeger.

**Others may look.** `stem-cell view add <name>` gives a person a link to the pages that the owner picks. Nobody can press
anything through it.

**Firm talks to firm.** An order goes from one machine to another, and the invoice comes back, signed by both, by
mail or through a door. Tried between two installs on one machine. Two firms have not done it yet.

## What is missing, by decision and not by oversight

- **Roles.** Others may look, but there is one owner, who is also the operator and answers every question.
- **Spreading across several machines.** Copies of one worker: yes. A cluster: no.
- **Automatic repair of the wiring.** A worker that nobody brings work to stands idle, and that is a lawful
  state. Only a person can ask for the missing sender to be built.
- **Work through the night, a look back at a whole month, a phone call in the evening.** Thought of, and put off.

**Not tried yet:** an ARM processor, a webhook sent by GitHub itself, a comment under a
real issue, Grafana and Langfuse as the place where the runs go.

**A model on your own machine works, and what it needs for daily work is not known.** One past question of the live
install went to `qwen3.5:4b` (3.3 GB) on a laptop with 12 threads and no graphics card. It gave the answer that the cloud
model had given, after 20 minutes and 4254 tokens of thinking, while the test suites ran beside it. At the speed that it
had alone, 6.3 tokens a second, that is about 12 minutes.

## What comes next, in order

1. **An install by a stranger.** The one command was typed by us, on machines of ours. The goal is under 30 minutes until
   the first useful result, for somebody who has never seen it.
2. **A month of work for someone real.** Count three things: how many times it got up by itself, how many
   times a person was needed, and how many steps went over to code. The check suites say it is sound; a month makes it
   trusted.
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
