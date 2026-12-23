# Process supervision — the part a cartridge must not own

A landed release does nothing on its own. `commands.start` in the landing manifest works the queue, and
until these units exist a target that landed cleanly has **no pages at all** until somebody types a
command by hand. That gap was real and it is what these files close.

They are **user units** deliberately: no root, no system-wide install, and everything they touch is the
instance directory the landing already created.

```bash
# read them first, then fill the three placeholders: where it landed, the port, the budget in dollars
mkdir -p ~/.config/systemd/user
for unit in stem-cell*.service stem-cell*.timer stem-cell.target; do
  sed "s|@TARGET@|$HOME/stem-cell|g; s|@PORT@|8899|g; s|@BUDGET@|5|g" "$unit" > ~/.config/systemd/user/"$unit"
done
systemctl --user daemon-reload
# one process for everything (a workstation):
systemctl --user enable --now stem-cell-console.service stem-cell-pump.service \
  stem-cell-due.timer stem-cell-supervise.timer
# …or a process per cell copy (a server):
systemctl --user enable --now stem-cell-door.service stem-cell-due.timer stem-cell-supervise.timer \
  'stem-cell-cell@dashboard' 'stem-cell-cell@task-intake:1' 'stem-cell-cell@task-intake:2'
systemctl --user enable --now stem-cell.target
loginctl enable-linger "$USER"   # so the organism survives logout
```

## What each one is, and why it is separate

| Unit | What it does | Why not merged |
|---|---|---|
| `stem-cell-door.service` | the door: proxies to whatever cells are running | a page falling over must not stop work being done |
| `stem-cell-cell@.service` | **one cell, one process, one copy** — `@task-intake:2` | a cell that dies takes only itself down |
| `stem-cell-due.timer` | calls `stem-cell due` once a minute | a timer is not a process; it should not hold one open |
| `stem-cell-supervise.timer` | asks once a minute which copies stopped beating | what systemd cannot see is a process that is up and doing nothing |
| `stem-cell.target` | one handle for all of it | so an operator has one thing to start and stop |

`stem-cell-console.service` and `stem-cell-pump.service` are the single-process shape: everything in one
process, which is right for a workstation and for development. Either shape works; do not run both.

The timer is why there is no scheduler daemon. `stem-cell due` reads the instance's schedule, works out
which occasions have come round, and exits. Every emission is keyed by its time bucket, so being called
more often than necessary costs nothing — and a scheduler that has to remember is a scheduler that can
forget.

## The port

`STEM_CELL_CONSOLE_PORT` is set in the console unit and nowhere else. No cartridge knows a port; the
organism has one door, and this file is where a machine says which number it is. Two instances on one
machine are two copies of these units with two ports and two `STEM_CELL_INSTANCE` values.

## Three ways a copy stops working, and what catches each

Worth setting out, because until 2026-08-02 only the first was covered and the other two were covered by
nothing — the queue's lease quietly handed the work to somebody else and the organism just ran thinner.

| It | systemd sees | What catches it |
|---|---|---|
| **crashed** (non-zero exit) | the unit failed | `Restart=always` |
| **exited 0** (a clean stop nobody asked for) | the unit succeeded, and stays stopped | `Restart=always` — this is why it is not `on-failure` any more |
| **hung** (alive, doing nothing) | a healthy running process | the heartbeat + `stem-cell supervise` |

The heartbeat is written from **inside the work loop**, not from a timer. A timer would go on insisting
the copy was fine while the loop was wedged, which is the exact failure it exists to catch.

`stem-cell supervise` distinguishes two words on purpose. **gone** = the pid is not there; the copy died
and left its heartbeat behind, and `--restart` brings it back. **silent** = the process is running and
not beating; restarting is not automatic, because starting a second copy of a hung one gives you two of
it and the first still holds its lease. That one goes to a person, through the journal and the inbox.

```bash
npx tsx scripts/stem-cell.ts supervise            # who is beating
npx tsx scripts/stem-cell.ts supervise --restart  # …and bring back the ones that are gone
```

It is also exported: `stemcell_copy_state{copy,role,state}`, `stemcell_copy_heartbeat_age_seconds` and
`stemcell_copies_not_beating` on `/_metrics`, so a monitoring system notices without anybody typing.

## After a landing

A process that is already running keeps the old release. The pump notices by itself: it looks up `current` on
every pass. The door, the console and the cells do not, so give the landing a hook it will run:

```bash
printf '#!/bin/sh\nsystemctl --user try-restart "stem-cell-*.service"\n' > ~/stem-cell/state/reload
chmod +x ~/stem-cell/state/reload
```

## What these units do NOT do

They do not restart a red release, and they do not decide whether it is healthy — the landing does that
before it switches, and rolls back within seconds if the answer is no. `Restart=always` here is for a
process that stopped, not for a verdict about whether it should have been running at all.

## The jail: each cell process inside bubblewrap

`stem-cell-cell@.service` can run every cell in a kernel jail. Switch it on for the whole organism, in
`config/organism.json` or in the target's `out/config/organism.json`:

```json
{ "sandbox": { "mode": "bwrap", "offline": ["dashboard", "crm-view"], "writable": { "contacts-import": ["/srv/cards"] } } }
```

Then `stem-cell cell <name>` starts itself again inside [bubblewrap](https://github.com/containers/bubblewrap)
(`apt install bubblewrap`) and only relays signals. Inside:

| What | Access |
|---|---|
| the whole system, the release, home | read-only |
| `/tmp` | private, empty |
| `out/` — queue, journal, ledger, finished steps | read and write: this is how cells talk |
| `out/config`, other cells' `out/cells/*` | read-only: a cell cannot grant itself anything, write itself a correction or touch a neighbour |
| its own `out/cells/<name>`, `runs/<name>` | read and write |
| `~/.claude`, `~/.codex` and the like | read and write, only for a cell that calls the model |
| paths in `sandbox.writable.<name>` | read and write: territory the deployment grants |
| network | open; none at all for a cell in `sandbox.offline` |

`stem-cell health` says when the jail is off, and whether bubblewrap works on this machine.
`mode: "bwrap"` without bubblewrap installed means the cell does not start: a jail that was asked for and is
missing is a failure, not a warning. The jail is per process, so `stem-cell console` (every page in one process)
is not jailed cell by cell; the per-cell units are.

Why bubblewrap and not systemd's own `ProtectSystem=`/`ProtectHome=`/`ReadWritePaths=`: in a **user** unit
they need user namespaces that some machines do not give, and on the owner's laptop (2026-12-17) they were
silently ignored, with no error. `PrivateNetwork=yes` did work there. bubblewrap worked on the same machine,
with no root and no daemon.

Home is empty inside the jail: what remains is the release, the node that runs it, the instance and the
model tool's own state. `~/.ssh`, browser profiles and other projects' files are not there to be read.

**Codex has its own, tighter jail** whether or not `sandbox.mode` is on: `-s read-only` stops Codex from
writing, not from reading, and it has no "no tools" mode. Every Codex call runs in bubblewrap with a root
that holds only the system's programs, `~/.codex`, a scratch folder and the step's folder. No bubblewrap, no
call; `STEM_CELL_CODEX_JAIL=off` switches it off on purpose.

**A password for the pages.** Set `STEM_CELL_CONSOLE_PASSWORD` in the instance's `.env` when a cell reads
mail: every route but `/_health` then asks for it (the browser's own dialog, or `Authorization: Bearer`).
Without it the pages are open to everything that reaches loopback on the box.

**A cell keeps only its own secrets.** One `.env` (`<target>/state/.env`) feeds the units that run workers or pages, but a cell's process drops, at start,
every name that only other cells declare in `[health] env`, and the engine's signing key. A secret that no
manifest declares is not dropped, so declare what a cell needs. `pump` and `run` hold several cells in one
process and cannot do this.

What it does not do yet: cut the network by what a cell declares. The collectors read web pages and do not
say so in their manifests, so a guess would break them. Until reading the network is a declared effect,
`offline` is the deployment's explicit list.
