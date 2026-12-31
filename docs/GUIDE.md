# Guide: what you can tell Stem Cell to do

The commands in the order in which a person needs them. After an install each of them is `stem-cell <something>`; in a
clone it is `npx tsx scripts/stem-cell.ts <something>`. `stem-cell help` lists them all. How to write a worker of your
own is in [skills/stem-cell/SKILL.md](../skills/stem-cell/SKILL.md), and why things are as they are in
[PLAIN.md](PLAIN.md).

[Install](#1-install) · [Workers](#2-workers-on-and-off) · [Where they ask you](#3-where-they-write-to-you-and-ask-you) ·
[Letters to others](#4-letters-to-others) · [Services](#5-outside-services) · [Models](#6-models) ·
[A step becomes code](#7-a-step-becomes-code) · [The apprentice](#8-the-apprentice-learns-from-your-mailbox) ·
[Report](#9-the-report) · [Copy and move](#10-copy-and-move) · [Visitors](#11-somebody-else-looks) ·
[Another firm](#12-another-firm) · [Monitoring](#13-monitoring) · [A worker of your own](#14-a-worker-of-your-own) ·
[Settings](#15-settings-by-hand)

## 1. Install

```bash
curl -fsSL https://github.com/xamresor/stemcell/releases/latest/download/install.sh | sh
```

Linux, no root. It needs `curl` or `wget`, `tar` and about 300 MB. When the machine has no Node 22.13 or newer, it
brings one for itself (tried on a bare Ubuntu 24.04: 26 seconds). What it downloads is compared with sums that are
written in the script, and the package is signed.

| Where | What |
|---|---|
| `~/stem-cell` | the program; in `state/` everything that is yours. Another folder: `… \| STEM_CELL_HOME=/another/folder sh` |
| `~/.local/bin/stem-cell` | the command |
| `~/.config/systemd/user` | units, so that it starts with the machine |

Then it asks three questions, and each may be left empty: which model the workers may ask, where they may write to you,
and who shall begin. `stem-cell setup` asks them again. At the end it shows the address of the pages and their password.

**A newer version:** the same command. It is laid beside the running one and tried first; when a worker of yours would not
run with it, nothing changes. What is in `state/` stays as it is.

**A container, or no systemd:** `stem-cell up` runs the pages, the queue and the clock in one process. In Docker add
`--init`.

**To remove it:**

```bash
systemctl --user stop 'stem-cell*'
cd ~/.config/systemd/user && systemctl --user disable $(ls | grep ^stem-cell)
rm stem-cell* ~/.local/bin/stem-cell && systemctl --user daemon-reload
rm -r ~/stem-cell          # with everything the workers know; first `stem-cell copy <folder>`, if you may want it back
```

## 2. Workers, on and off

A new install runs nothing that nobody asked for. Six workers are on: the ones that draw the pages, the place where
questions wait for you, and two that look after the rest.

```bash
stem-cell workers                  # who is there, what each one is for, who is on
stem-cell on lead-triage           # asks for the permission, the settings and the password it needs
stem-cell off lead-triage          # its messages wait
stem-cell run lead-triage --json '{"…": "…"}'      # once, now
stem-cell secret TELEGRAM_BOT_TOKEN                # typed without being shown, kept in state/.env
stem-cell health                   # would each of them work here, and if not, why
```

`on` switches a worker on only when it would work. A permission is one thing outside the worker's own folder: to send, to
write somewhere, to show a text to a model. A script says it in one line:
`stem-cell on day-brief --allow corpus.egress --set …`.

**The jail.** Where `bubblewrap` works, each worker runs behind a wall that Linux keeps: your home is empty for it, other
workers' folders and the settings can be read and not written, the passwords cannot be read. A worker that needs a folder
of yours stops with the line that opens it for `organism.json`. `health` says when the jail is off.
More in [scripts/systemd/README.md](../scripts/systemd/README.md).

## 3. Where they write to you, and ask you

```bash
stem-cell secret TELEGRAM_BOT_TOKEN                # a bot of your own, from @BotFather
stem-cell place add owner telegram                 # waits for a word from you to that bot
stem-cell place add owner mail you@example.com     # or by mail
```

From then on a worker that must not decide by itself asks you there. In Telegram a question comes with a button for each
answer. Without such a place it waits on the page "Входящие" of the console and in the terminal:

```bash
stem-cell inbox                                    # what waits, with the whole text
stem-cell inbox letter:b3ac26628d25 send           # an answer
stem-cell inbox letter:b3ac26628d25 correct "Dear Anna, tomorrow."
```

After a day it reminds you once. When the time is over nothing was done, and you can still answer: **silence allows
nothing.** `remindHours` and `defaultDueHours` of `human-inbox` change both times.

The questions, the reports and the first page of the console speak the language of `language` in
`out/config/organism.json`, `"en"` or `"ru"`. The other pages are partly in Russian for now.

## 4. Letters to others

All letters go through one worker, the courier. It has an address book, and a worker says only a name.

```bash
stem-cell place add anna mail anna@example.com
stem-cell place add team slack/conversations_add_message --args '{"channel_id": "C0123", "payload": "{{text}}"}'
stem-cell place                                    # the book, and what happens before a letter goes
stem-cell place try anna                           # one line, the whole way
stem-cell receipts                                 # what has left: the words, to whom, who allowed it
stem-cell receipts 3f2a91c07b                      # and how it came to that, run by run
```

What happens before a letter leaves, for each place:

| | |
|---|---|
| `--ask unverified` (the usual) | you see it first when nobody vouches for its content: it was made from a stranger's text |
| `--ask always`, `--ask never` | each one, or none. A text that looks like an attempt to give orders is shown even then |
| `--hold 5` | a letter nobody was asked about lies five minutes with a "stop" under it. The button is in your Telegram: without one the letter leaves at once. `0` = it always leaves at once |
| `--mistake 5` | what one wrong letter there costs, in dollars. A writer that made no mistakes is asked about less and less, and one letter in twenty is shown to you anyway |

When you correct a text you see it once more before it goes. The receipt keeps the words, the place, who said yes and the
runs that led there.

## 5. Outside services

Services are connected once, for all workers, over [MCP](https://modelcontextprotocol.io).

```bash
stem-cell connect                                  # the list, and the ones it knows by name
stem-cell connect add github                       # asks for the key it needs
stem-cell connect add shop --url https://shop.example.com/mcp --key SHOP_TOKEN
stem-cell connect add notes -- npx -y some-mcp-server@1.4.2
stem-cell connect try github                       # its tools: which read, and which act
stem-cell connect allow github issue_read --worker issue-answer
stem-cell connect call github get_me               # by hand
```

Known by name: `github`, `mailbox`, `google`, `notion`, `jira`, `slack`, `home-assistant`, `n8n`, `zapier`, `files`.
Facebook pages and WhatsApp go through `zapier` or `n8n`. What was tried with each one is in the field `checked` of
[config/services.json](../config/services.json): most of them were only started with a made-up key.

- To connect a service allows nobody anything. `allow` names the worker and the tool.
- A program after `--` runs on this machine, in a jail of its own. Name its version, so that it does not change by itself.
- In the jail it sees no folder of yours. `stem-cell connect open notes ~/notes` shows it one, and with `--write` it
  may change what is there. A program that you wrote yourself needs that for its own folder; when it fails, the
  command is said.
- A program that talks to Docker needs its socket, and the jail hides it: run it apart and connect it by `--url`.
- A service that lets you in only through a login page has no key to give. `npx -y mcp-remote <url>` may help; that
  was not tried here.

## 6. Models

```bash
stem-cell models find                              # what is here: Claude Code, Codex, Ollama, keys in the environment
stem-cell models use sonnet                        # for everybody
stem-cell models use llama --for day-brief         # for one worker
stem-cell models add house --via openai --url http://192.168.1.20:8000/v1 --model qwen3 --price free
stem-cell models add small --via openai --url https://api.mistral.ai/v1 --model mistral-small-latest --key-env MISTRAL_API_KEY --price "input=0.1 output=0.3"
```

Any service of the usual shape (OpenAI's chat completions) will do, also one in your own house. A worker never holds
a key: the process outside its jail asks for it.

**Which model is good enough here?** `measure` puts the past questions of one step to every model on the list and counts
who gives the same answer as the reference, how fast and for how much. It says beforehand what that may cost.

```bash
stem-cell measure lead-triage/judge --models sonnet,haiku,llama --cases 10 --max-usd 1
```

**Money.** `STEM_CELL_BUDGET` in `state/.env` is the total for all time, `budget_usd_per_day` in the settings the
limit for 24 hours; both are 5 dollars on a new install. At a limit the work waits. A call whose price nobody named
counts at the whole reserve and is shown as "price unknown". `stem-cell cost` shows where the money goes.

**Say it once more, in your words:** `stem-cell correct lead-triage "never take work in another city"`. The model
reads that line before every answer, and an update does not take it away.

## 7. A step becomes code

Most questions that a worker puts to a model repeat. So a model can write code from its own past answers, and the code
answers from then on: free, in a millisecond, and with the model asked only when the code is not sure.

```bash
stem-cell on step-smith && stem-cell on step-switch
```

From then on it goes by itself:

1. **The nurse counts** the answers of the model. After every 20 of them she says so.
2. **The smith asks a model** to write the code from the past answers. Every third answer is held back.
3. **The code is measured** on the answers it has not seen. It may say "not sure"; it may not be wrong. It is kept when it
   does better than the code before it.
4. **It runs beside the model** for nothing and is compared with each new answer.
5. **When it has reached the goal, you are asked** whether it shall answer. After that every third answer is still
   checked against the model until there are 50 checks, and one in twenty from then on. Code that falls below the goal
   goes back to learning.
6. **After the next 20 answers it is written anew**, until it gives all the answers that the model gives. When five tries
   in a row have brought nothing, that ends. The step was taken for more codable than it is, and is marked so:
   `stem-cell cost` calls it "not-codable" and says how much of it the code can do. That part stays with the code, once
   it has reached the goal, and the rest with the model.

Each part of the code earns its own trust: a part that has not yet been right on a real case, or in less than four of
five, does not answer.

**What must not get lost.** One order among fifty advertisements: code that throws it away is still right 49 times. So the
step can name the answers that are dear, in its `cell.toml`:

```toml
[steps.compare]
format = "jsonl"
key = "id"
equal = ["fit"]
dear = ["keep"]
```

You are not asked about code that has given another answer in the place of a dear one, whatever its percentage. Every third
of its answers is checked for good, not one in twenty. A check that finds a dear one thrown away takes the model's answer,
and the code is put back beside the model at once.

For this a step keeps its last 200 answers together with their questions, on your machine and none longer than 30 days.
`cases = 0` under the step in its `cell.toml` switches that off, and the step then stays with the model.

```bash
stem-cell learned                                  # which steps have code by now, how good it is, what it saved
stem-cell learned lead-triage/judge                # the code itself; with on, off or try you decide
stem-cell learn lead-triage/judge                  # write it now
stem-cell learn lead-triage/judge --from old.jsonl # first bring the answers that a model gave before, then write
stem-cell rehearse lead-triage/judge               # a draft of your own against the past answers, free
```

**Old answers count as well.** Whoever has asked a model the same thing for months has its answers in a log, and need not
wait for new ones. Put them into a file, one line for each:

```json
{"input": {"text": "Do you deliver to Riga?"}, "answer": {"kind": "delivery"}, "at": "2026-03-01T09:00:00Z", "provider": "openai"}
```

`input` holds what stands in the prompt as `{{input.…}}`, and `state` what stands there as `{{state.…}}`. `provider` says
whose model it was, because the letters are shown only to a maker that has had them. The newest 200 find room beside those
that were given here, every third of them is kept back for the exam, and after 30 days on this machine they are deleted.
Take only answers to the question as it is asked today: with another prompt they teach something else.

**The goal and the rhythm are yours.** Of the last 50 answers of the code, 95% have to be the same as the model's. It is
written after every 20 answers, and given up after 5 tries that brought nothing. All four numbers are settings, for one
worker or for all of them:

```bash
stem-cell learned lead-triage --goal 100 --sample 50   # one worker; without a name it is for all of them
stem-cell learned lead-triage --every 20 --tries 5
```

- Until the code is there, the model answers everything, and each answer of the code is checked against it. "Not sure" is
  no answer and does not count.
- The answers it was measured on when it was written count as well: its writer had not seen them. Once 50 later ones have
  come, only these count.
- A try has brought something when the new code gives five answers in a hundred more than the one before, or makes few
  enough mistakes for the goal where the one before did not. A step that was given up is tried once more when the share
  of answers its code gives has moved by 20 points and that is no accident, when you ask the model something else, or when
  you say `stem-cell learn`.
- A try costs 25 to 30 cents with Claude Sonnet. By our count there are 9 to 15 of them before that ends, so a step takes
  two to five dollars in all.
- Five fruitless tries are not many. In two of four rounds on the same letters, code that reached the goal in the end had
  four of them behind it. `--tries 8` gives it more time.
- Who has set a goal has said yes to what reaches it: the code then begins by itself, and the weekly report says so. With
  the goal that comes with Stem Cell you are asked first.
- What the goal promises, by our count: with 95 of 50 no more than 4 wrong answers in a hundred go out, however good
  or bad the code is. A smaller sample is full sooner and says less: with 95 of 20 it can be 7, because twenty
  answers are soon right by luck.
- When a new kind of letters comes in after that, it is seen late. With one check in twenty about 33 wrong answers go out
  first, with one in ten about 15 (`policy.codability.check` in `organism.json`, `0.1`).
- With 100, one other answer among the last 50 is one too many. Code that is right 95 times in a hundred needs about 240
  answers before 50 of them in a row are right, so 100 can take long.
- Raise the goal, or ask the model something else, and the code goes back beside the model until it has proved
  itself again.

The numbers lie under `learned` in `out/config/cells/<worker>.json`, or in `out/config/organism.json` for all of them.

The other thresholds are `rewriteAt` and `rewriteUsd` in the settings of `nurse` (a try is due after 20 dollars as
well, if they come before the 20 answers), and `policy.codability` in `organism.json`. What one wrong answer of a
step costs can be written into the settings of `step-switch` (`mistake`); then the code begins without a question as
soon as asking the model costs more than its mistakes.

**What it gave so far,** on the past answers of a live install that judges job offers (2026-12-23): code written by
Claude Sonnet for 15 to 26 cents answered 63 of 203 later letters rightly by itself, was wrong in 6 and left the
rest to the model (three sets of letters, the average of two codes for each). `"model": "opus"` in the settings of
`step-smith` writes for three or four times the price, and its code answers about a quarter more.

**A new source of letters** needs answers of its own, not many: on a job board that the code had never seen, code learned
from the first 16 answers gave 6 to 8 of the next 16 by itself, none of them wrong.

**Such code for another machine.** `stem-cell learned give lead-triage/judge code.json` writes it down signed,
without your letters; names, addresses and numbers from them are looked for first. `stem-cell learned take
code.json` tries it over there on that machine's own answers before it is kept, and it still learns beside the model
before it may answer. Three warnings:

- It helps where the same kind of letters comes in. Code learned on one job board knew the answer to 8 of 32 letters of
  another one, and was not sure about the rest. Sixteen answers of that board's own taught more than that.
- A trap that never shows itself in the trial cannot be seen in the trial. Take code only from somebody you know, and read
  it: `learned take` shows it.
- Not for a step where one wrong answer is dear.

## 8. The apprentice learns from your mailbox

You put the letters of a shop into the folder "Invoices", and the newsletters into the trash. The apprentice sees that,
proves on the past year that it would have done the same, and only then asks for one habit.

```bash
stem-cell habits mail                              # a mailbox: address and password; it only looks
stem-cell habits                                   # what it has seen, and what it could take over
stem-cell habits on 3                              # yes, without waiting for its question
stem-cell habits never 3
```

- It asks for a habit when it has said ten times beforehand what you did, and was right in nine of ten.
- It only moves letters, into a folder or into the trash. It sends nothing and deletes nothing, and asks no model.
- When you put one back, it notices. Twice, and it stops doing that and says so.
- **Gmail empties the trash after 30 days**, so a mistake there can be mended only so long.

Google and Microsoft: Google wants an app password (it needs two-step login). Microsoft's own mailboxes let no program in
with a password, so they do not work here.

## 9. The report

```bash
stem-cell report                                   # now, in the terminal
stem-cell on owner-report                          # once a week to your place; "every": "day" for each morning
```

First what needs you: questions that wait, workers that stand still. Then what was done, what it took and what was
saved. It also comes when nothing happened, because a letter that does not come is how you learn that the machine is
dead.

## 10. Copy and move

```bash
stem-cell copy /mnt/disk --keep 7                  # one file that opens with a password; older ones are deleted
stem-cell move /mnt/disk                           # the same, and the workers stop here for good
stem-cell restore stem-cell-2026-12-23-1801.copy   # on the other machine
```

The file holds everything: the queue, the journal, the settings, the memory of the workers and the passwords.
**Without its password it is lost.** What was on the new machine is put aside and not deleted. `stem-cell move
--undo` lets the old one go on; never let both run, because then two machines answer the same people.

Each night, without anybody typing the password:

```bash
stem-cell secret STEM_CELL_COPY_PASSWORD           # at least 10 characters; write it down somewhere else, too
crontab -e                                         # 0 3 * * * $HOME/.local/bin/stem-cell copy /mnt/disk --keep 7
```

## 11. Somebody else looks

A partner, a bookkeeper or a client may see what the workers have done, on their own phone, and cannot change anything.

```bash
stem-cell view add anna --pages dashboard,runs-page --days 30      # a link, shown once
systemctl --user enable --now stem-cell-view                       # the door for it, port 8898
stem-cell view                                                     # who may look, at what, when they last did
stem-cell view remove anna
```

The first page says what was done in the last seven days. The link works in your own network. For people elsewhere
put a server with https in front of the door, or a private network such as Tailscale. The runs page shows notes and
reasons, so think before you give it to somebody outside.

## 12. Another firm

The machine of a bakery orders flour from the machine of a mill, and the invoice comes back. Orders are signed, both
sides keep the signatures, and nobody stands between the two firms.

```bash
stem-cell partner card --name "Bakery Ltd" --mail  # who you are for them; give them that text
stem-cell partner add mill mill.card --takes invoice   # theirs; compare the four groups of letters by telephone
stem-cell partner try mill
stem-cell partner                                  # what went there, what came, what was not signed for
```

By mail an order takes up to an hour, because the mailbox is read once an hour. With a door
(`partner door`, behind a server with https) it takes a second. It is signed and not encrypted. The exact format is in
[PARTNERS.md](PARTNERS.md), and both machines on one laptop in
[examples/two-firms](../examples/two-firms/README.md).

## 13. Monitoring

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318      # a line in state/.env, then: stem-cell reload
OTEL_METRICS_EXPORTER=none                             # one more for Jaeger, which takes no sums
stem-cell telemetry                                    # where it goes, and how that is going
stem-cell telemetry send --since 7d
```

Every run and its steps go to Grafana, Jaeger, Langfuse or any other OpenTelemetry collector: who worked, which model
was asked, how long, for how much, how it ended. No prompt, no answer and no note goes there, unless
`STEM_CELL_TELEMETRY_NOTES=1` allows the notes. A Prometheus can also come and ask at `/_metrics`.

**Old work nobody needs any more.** When a worker stood still while the clock went on, its queue is full of old occasions:

```bash
stem-cell queue                                        # what lies there, for whom, since when
stem-cell queue drop getapro-collect --older 12h       # shows what would go; --type takes one kind only
stem-cell queue drop getapro-collect --older 12h --yes
```

Nothing has to be stopped for it. What a worker has in hand stays with it, and so does what waits for a time it was given.
The journal keeps the list of what was dropped, and a repeat of a dropped message does not bring it back.

## 14. A worker of your own

`cell-smith` writes one with a model. You say what comes in, what goes out and what it is for:

```bash
stem-cell on cell-smith --allow territory.write --allow corpus.egress
stem-cell run cell-smith --json '{
  "name": "invoice-reminder", "domain": "billing",
  "consumes": ["task.billing.invoice_overdue"], "produces": ["task.comms.send_requested"],
  "purpose": "An unpaid invoice comes in: {number, client (the name of a place), amount, currency, days_late}. The client gets a short polite reminder, a firmer one from the fifteenth day on. For one invoice never more than one letter in seven days. No model is needed for it." }'
stem-cell check invoice-reminder                       # its types, its tests, the layer rule
stem-cell on invoice-reminder
stem-cell run invoice-reminder --json '{"number": "2026-118", "client": "acme", "amount": 240, "currency": "EUR", "days_late": 18}'
```

This one took 67 seconds and 35 cents with Claude Sonnet (2026-12-23), and works as it came. The draft is refused when its
tests are red or when it holds code outside of its steps. Read it before you switch it on: it stands in
`state/genome/<name>/`, and an update does not touch it. By hand, or with a coding agent:
[skills/stem-cell/SKILL.md](../skills/stem-cell/SKILL.md), section 3.

## 15. Settings by hand

Everything a command writes stands in a file you can edit. In `~/stem-cell/state`:

| File | What |
|---|---|
| `.env` | passwords and keys, the total budget, the port. Only you can read it |
| `out/config/organism.json` | for everybody: `effects_allow`, `budget_usd_per_day`, `language`, `timezone`, `sandbox`, `policy` |
| `out/config/cells/<name>.json` | for one worker, over what is in its `config.json` |
| `out/config/models.json`, `connections.json`, `viewers.json` | the lists of `models`, `connect` and `view` |
| `genome/<name>/` | workers of your own |

After a change: `stem-cell reload`. An update touches none of them.
