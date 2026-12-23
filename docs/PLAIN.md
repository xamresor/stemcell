# In plain words

This file says the same as `docs/LAYERS.md`, without the jargon. If a word below needs explaining, that is a
mistake: tell me and I will remove it. The Russian original is `docs/PLAIN.ru.md`.

## What this is

A set of workers that live on your server and do routine work: sort listings, draft a reply, put together a
morning brief, keep a card file in order.

Each worker is one folder on disk. The folder holds a description of what the worker does, its settings, its
steps and its tests. Nothing else. A worker cannot go to the network on its own, cannot reach into another
worker's folder, and does not decide who gets its result.

## Three levels, and why three

**The first is the household.** The message queue, the journal, the wallet, the clock, access to the model.
Every worker uses it, and it belongs to the machine, not to us. It can be swapped: another queue, another
model. The workers do not notice.

**The second is the part every worker shares.** Take a message, check that the worker is allowed what it asks
for, hold the money, call its steps, check the result against the files on disk, write down what happened and
announce that it is done. This part is written once and is the same for all.

**The third is the worker itself.** Its steps: one step may think with a model, another may be plain code.
Everything specific to one job lives here and only here.

The point of the split: a new job means one new third-level folder. The queue, the money, the records, the
restart and the checks are already there.

## How workers talk

They do not talk to each other directly. A worker that has finished announces: "this happened". The message
goes into the shared queue. Another worker said in advance: "I need messages of this kind", and it picks them
up itself.

Two things follow:

- **Nobody assigns the work.** There is no boss handing out tasks. Each worker takes its own.
- **A worker's job ends at its message.** Who picks it up is not its concern. A worker that gets no work just
  stands idle. That is normal, not a failure.

Workers run at the same time and independently. Each does only what it was made for.

## Why you can trust it

**Files decide, not words.** After a step that thought with a model comes a step that opens the files and
looks: they exist, they are not empty, they hold text and not placeholders. If the model said "done" and the
disk is empty, the work counts as unfinished. The model's word decides nothing.

**What is unclear goes to a person.** If the task does not say what was meant, the worker does not guess. It
writes "unclear", and that becomes a question with a name and a deadline. A missed deadline allows nothing:
silence is not consent.

**The machine grants permissions, not the worker.** Anything outside the worker's own folder (send a letter,
write into another directory, hand a text to the model) must be declared in advance. The machine lists what is
allowed. If the two do not match, the worker does not start at all.

**Money is held in advance.** Before a call to the model the wallet reserves a sum; after the call it charges
what was really spent. There is a limit for one run, for one day and for everything together. With no money
left, the worker goes to sleep. It does not go into debt. When nobody named the price of a call, the report says
"price unknown" and the whole reserve counts as spent. A zero there would be untrue.

**What is done is not done twice.** The power may go in the middle of a job. The worker then goes on from the
last step it finished: an answer it has saved is not bought again, and a letter that went is not sent again.
There is one moment nobody can judge: the power went while the letter was being sent. Then nothing is sent, and
a person is asked to look.

**When the model cannot be asked, the work waits.** Its limit is reached, the service is down, nobody has logged
in: the job goes back into the queue and does not count as failed.

**Every step is written down.** What ran, how long it took, what it cost, how it ended. Every report is a
reading of this journal, not a separate counter somebody keeps by hand. Anything that looks like a password or a
key is hidden before it gets into the journal.

**You can tell it what to do differently.** One line in your own words, "never take work in another city", and
the model reads it before every answer. The line stays on your machine, so an update does not take it away. Only
the model reads it: a step that is plain code by now does what its code says.

## Why it gets cheaper with time

A step that keeps giving the same answer gets rewritten as plain code. The result is the same, and the call to
the model is gone. The decision is not made by feel. First the code runs silently next to the model and the
answers are compared. Only when they have agreed for long enough does the code replace the model. If it starts
making mistakes later, the step goes back to the model.

Code meets cases its rules say nothing about. It may then say "not sure", and the model answers that one case.
New code can also be tried on the answers the model gave before: that is free and changes nothing.

One more check is whether the rewrite pays off: it makes sense only when the saving is larger than the time the
rewrite takes.

## How it gets onto a machine

Everything is packed into one archive file, signed, and arrives on the server as one parcel. The install needs
no internet.

The order: the archive is unpacked next to the running version; the signature and the checksum of every file
are checked; the data of the previous version is attached; a check "is everything ready to work" runs. Only if
that check passes does the new version become the working one. If it does not, nothing is switched and the
previous version keeps running. After the install the checksums of the files are remembered, so a later manual
edit shows up.

## Nine rules behind the design

The engineering version with the reasons is in `docs/LAYERS.md`. Here is the same in plain language.

1. **One entrance.** A worker is started either by a message from the queue or by a direct call with
   parameters, and both lead into the same code. A second entrance would mean a second set of rules, and one
   day something would slip past it.
2. **The direct call is a fallback, not a choice.** Where there is a queue, work goes through it. Parameters
   stay for tests and for a machine with no queue at all.
3. **The message format is borrowed, the addressing is ours.** We took a ready common message format so that
   other systems can plug in. Who passes what to whom is our decision, not the format's.
4. **Their version is not our version.** Every stored message records which version of the format it was made
   with, so an old message can still be read a year later.
5. **Everything declared is in the worker's description.** What it needs, what it gives, what it is allowed,
   how to check it is ready. A declaration visible only in the code is a declaration people forget.
6. **A signature is a label, not a lock.** It says where the worker came from and that nothing changed on the
   way. It does not protect against the owner of the machine and should not: the server is theirs.
7. **The smith reads the shape, not the content.** When a new worker is being built, the builder sees field
   names, types and counts. It does not see rows from someone's database or the text of letters.
8. **Workers come in two kinds.** One does work, the other draws a screen. They are allowed different things.
   For the one that does work, holding state in its hands is a bad sign. For the one that draws, the state is
   the screen.
9. **"Exactly once" holds exactly as long as we remember.** A repeat is recognised by its key, but our memory
   of a message lasts fourteen days. After that only a mark on the receiver's side protects, and promising
   more would be untrue. An action outside, a letter or a payment, gets its own mark before it starts, and is
   never repeated by itself.

## Glossary: my word → the plain one

| I wrote | It means |
|---|---|
| medium | the machine's household: queue, journal, wallet, clock, access to the model |
| cell | a worker; also the part every worker shares |
| genome | the steps of one worker: what it can do |
| cartridge | one worker's whole folder: description, settings, steps, tests |
| envelope | a message between workers |
| spool | where messages wait until they are picked up |
| manifest | the file that describes a worker: what it takes, what it gives, what it is allowed |
| effect | an action outside the worker's own folder: send, write, hand a text to the model |
| latch | a mark that this oddity has been reported already, so it is not repeated every hour |
| evidence-wins | the result is judged by the files, not by the model's words |
| anabiosis | work stops when the money runs out, with no overspending |
| mitosis | the same worker started several times to keep up |
| DTC (trouble code) | a short label of a fault with a snapshot of the situation, as in a car |
| once | this step acts outside, and it is never repeated by itself |
| corrections | what the owner told the model to do differently, one line each |
| shadow | the code runs silently next to the model and the answers are compared |
| rehearsal | new code is tried on answers the model gave before; free, and nothing changes |
| replay | a step plays back an answer recorded earlier and makes no new call to the model |
| canary | ask the model once in a while anyway, to notice when the code starts lying |
| crystallization | replacing a thinking step with plain code |
| boot gate | a worker does not open if it was not granted what it asked for |
| landing | installing a new version on a machine |
| seed | the first install from scratch on a clean machine |
| pin | the list of file fingerprints that shows manual edits |
| nurse | a worker that watches the others and says what it sees, and does nothing itself |
| cell-smith | a worker that builds new workers; only a person installs them |
| door | the one entry point through which the workers' pages are seen |
| step | one action inside a worker: think with a model or run code |

## What is not here, said honestly

There are no roles and no access control: one owner is assumed, who is also the operator. There is no
spreading across several machines. There are no ready adapters to other systems: each adapter is a separate
worker that has to be written.
