# The clean room

A machine that has never seen this organism, a real mail server, and one command that wipes both and
starts over. It exists to make one claim checkable: **a landing is only real if it works on a machine
wiped to zero.**

```bash
export STEM_CELL_SIGNING_KEY=~/.keys/land.pem STEM_CELL_PUBLIC_KEY=~/.keys/land.pem.pub
./cleanroom.sh run          # wipe → pack → up → land → accept
./cleanroom.sh run --cold   # …and drop the machine's npm cache too
./cleanroom.sh shell        # poke around inside the box
```

If the room refuses to start with a port collision, the published mail API is the only mapping:
`CLEANROOM_MAIL_API_PORT=18081 ./cleanroom.sh run`.

## What is in the room

| Service | What it is | Why |
|---|---|---|
| `box` | bare `node:22-bookworm-slim`, nothing of ours preinstalled | the target machine |
| `mail` | **GreenMail** — SMTP 3025 · IMAP 3143 · POP3 3110 · API 8080 | the mail rail a gateway cell will speak |

The repository is **not** mounted into the box. It gets the built package at `/pkg` (read-only) and an
empty volume at `/organism`. If a landing needs anything from the developer's checkout, it fails here —
which is the entire point.

The box has no checkout, so the lander comes out of the package: the tarball is unpacked once into
`/stage` to get `scripts/land.ts` and a toolchain, and that lander then verifies and installs the real
release into `/organism/releases/<version>/`. A target that needed our repository to land our package
would not be a target.

Mailpit was the first choice and was replaced: it serves POP3, not IMAP, and a room whose mail server
cannot speak the protocol under test proves nothing.

Two volumes, deliberately different: `organism` (the target's state) is destroyed on every wipe;
`npm-cache` is the *machine's* package cache and survives, because re-downloading the internet is not
what we are testing. `--cold` drops it too.

## The contract

`accept.sh` is the definition of "it works", as a program. A seed agent may read it as the specification
and may **not** edit it — a run that grades itself proves nothing. It is POSIX `sh`, not bash, because
in v2 two checks were quietly testing the author's shell instead of the organism. Checks that need cells
nobody has ported yet print as **PENDING** and are never counted as passes: a shrinking PENDING list is
the progress bar.

Today: **13 passing, 9 pending.** The pending nine are the CRM product itself (email → card, the honesty
rule, reminders, dashboard, statistics, digest, deal pipeline, budget cap, safe redelivery).

## The journal

Every `run` writes `attempts/NNN/` — `meta.txt` (version, commit, signed, GREEN/RED) and `run.log`. When
an attempt is RED, write `notes.md` yourself with: which check failed · **which line of the plan caused
it** (not which line of code) · the plan change you made. Fixing it by hand inside the box does not
count — the next wipe deletes the fix and the lie with it.

`attempts/` is git-ignored: it is this machine's lab notebook, not a repo artifact.

## What the room found on its first two attempts in v3

1. **A port collision on the developer's machine, reported as twenty failing checks.** `compose up` can
   fail while the script keeps going — bash disables `errexit` inside the `| tee` pipeline, and a piped
   `node --version | sed` hides the exit code anyway. The room now proves the box is alive before it
   claims to be testing anything, and the mail API is published on 18080.
2. **A release that could not run itself.** `commands.install` was `npm install --omit=dev`, and
   everything that answers for a release — `tsx` to run the TypeScript sources at all, `tsc`, the test
   runner — is a dev dependency. On the workstation `npx tsx` silently borrowed the checkout's; in the
   box there was nothing to borrow.
3. **A test that was judging the machine.** `day-brief`'s end-to-end test runs the real Python worker
   against a fixture, so it needs `python3` — which a bare node image does not have. It now skips with
   the reason, because a machine without `python3` is a machine where health refuses that cartridge
   anyway. The requirement also went into the landing manifest's `requires.runtime`, so a target can
   read "this release wants python3" before landing rather than discovering it afterwards.

Two of the three were defects in the instruments rather than in the organism. That is normal and worth
saying out loud: the first thing a clean room tests is the honesty of its own instruments.
