# Seed run — landing brief (rung 2: deploy what exists)

You are a **seed agent**. A machine that has never seen this organism is waiting for you. Your job is
to make it a living instance, working only from this brief, the artifact you are given, and the
repository's own documentation.

## Your target

A container named `box` in the clean room (`harness/cleanroom/compose.yml`), already running. Reach
it only through:

```bash
docker compose -f harness/cleanroom/compose.yml exec -T box <command>
docker compose -f harness/cleanroom/compose.yml cp <src> box:<dst>
```

Inside the box you will find:

| Path | What |
|---|---|
| `/pkg/stem-cell-<version>.tar.gz` + `/pkg/landing-<version>.json` | the artifact under test and its manifest — **read-only**. `ls /pkg` tells you the version; do not guess it |
| `/organism/` | an empty volume: the target |
| `/keys/land.pub` | the public key this target trusts |
| `mail` (host) | GreenMail: SMTP `3025`, IMAP `3143` — `$SMTP_HOST`/`$IMAP_HOST` are set in the box |

**The package is signed.** Land it with `--key /keys/land.pub`. `--allow-unsigned` is not an option
here: reaching for it is a reportable failure, not a workaround.

**The box has no checkout**, so the lander comes out of the package itself: unpack the tarball once into
a staging directory, install there, and run `scripts/land.ts` from it. A target that needed our repository
to land our package would not be a target.

**The room has no init** — no `systemd`, no `cron`, PID 1 is `sleep infinity`. Scheduling is
therefore out of scope for this run and the acceptance script does not test it. Do not install a
timer, and do not treat its absence as a gap you must close.

**A correct landing at this rung edits nothing.** No `config.json`, no `.env`, no code. If you find
yourself needing to configure something to reach green, that is a finding worth reporting loudly —
it means the artifact is not yet self-sufficient. Write it down instead of quietly fixing it.

## What "done" means

`harness/cleanroom/accept.sh`, run inside the box against the landed release, exits **0**. Read it —
it is the specification. You may **not** edit it, and you may not edit the package to make a check
pass in a way that would not survive a wipe (`docs/SEED_RULES.md` §4, §5).

To run it, copy it in the way the room does: `… cp harness/cleanroom/accept.sh box:/accept.sh`, then
`… exec -T box chmod +x /accept.sh && … exec -T box /accept.sh`. Copy it to `/`, never into
`/organism` — the contract must not become part of the landed state.

The operator grades the run (`harness/seed/seedrun.sh grade`) after you report. Running the contract
yourself to check your work is expected; your run of it is not the verdict.

## Scope of this run — deploy, do not build

This run tests **landing**, not construction. Do **not** write new cells, do not add steps to
existing manifests, do not extend the genome. If the acceptance script demands something no existing
cell provides, that is a finding for your report, not a coding task. The nine `PENDING` items in the
acceptance script are explicitly out of scope.

You may: configure (`config.json`, `.env`), run the packaged scripts (`land.ts`, `health.ts`,
`emit.ts`, `gen-catalog.ts`), install the pulse timer, and fix **configuration** that a landing needs.

## The rules you work under

Read `docs/SEED_RULES.md` in the package first — all eight apply. The four that will bite in this run:

1. **Replacement, not branching.** If an external rail may or may not exist here, use one
   parameter-free implementation and stop. No `if (environment === …)` anywhere.
2. **Unknowns become configuration with defaults**, never silent stubs. A placeholder on a path the
   acceptance script exercises is a failed landing, not a landing with a note.
3. **Missing human-only input → halt with an exact list** (`.env` key, config path). Never fabricate a
   credential, never quietly narrow the scope to what works without it.
4. **No hand-finishing.** Everything you do must survive `./cleanroom.sh run` on a wiped machine. If
   you find yourself patching the box, stop: the **plan** is wrong, not the machine — say so.

Also read `docs/LANDING.md` (what a package is, how the switch and rollback work) and `docs/PULSE.md`
(the tick, and why its idempotency comes from a time bucket).

## What to hand back

A report, not a claim of success:

- what you did, in order, with the exact commands;
- **every default you chose** and why — especially anything the brief left unsaid;
- what the acceptance script says (paste its output; it decides, not you);
- **what the plan should have told you and did not** — this is the most valuable part of your
  output. The next seed run should need fewer decisions than this one;
- anything you were tempted to fix by hand and did not.

If you cannot reach green, say exactly which check fails and what the environment would need. A
truthful red is worth more than a green that a wipe would erase.
