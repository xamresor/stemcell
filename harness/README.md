# harness — the five ways this organism is doubted

Five suites, five different questions. None of them needs an AI call except `seed`, and that is
deliberate: a check that costs money gets skipped.

| Suite | The question | Command |
|---|---|---|
| **mutations/** | would the gate catch a landing that is broken? | `npm run mutations` |
| **cleanroom/** | does a landing work on a machine wiped to zero? | `harness/cleanroom/cleanroom.sh run` |
| **playgrounds/** | does one organism serve businesses it was not shaped for? | `npm run playgrounds` |
| **stress/** | what happens when the MACHINE misbehaves? | `npm run stress` |
| **seed/** | can an agent land it from zero, given only the brief? | `harness/seed/seedrun.sh prepare` → agent → `grade` |

`docs/LAYERS.md` §Replacing v2 makes the first four the condition for taking over from v2: v3 takes
over when it passes the same four, and not before. **All four are ported**: mutations 11/11 ·
cleanroom 13/13 (9 pending) · playgrounds 4/4 · seed (opt-in, spends real money).

**stress** is the one suite v2 never had, added 2026-08-02 — and it was added because five failure
modes had been reasoned about carefully and run zero times. First run: 5/5 pass, two of them only
after the scenarios themselves were fixed, which is the usual ratio and the reason for running them.

## What each one refuses to prove

**mutations** is aimed at the *gate*, not the code. Ordinary mutation testing breaks the code and asks
whether the tests notice; here the thing worth doubting is the acceptance itself, because a gate that
waves everything through is worse than no gate — it manufactures confidence. Eleven mutations, each
imitating a real way a deployment gets damaged: a byte changed in transit, a smuggled script, a dropped
signature, a stale registry, a token pasted into a config. **A surviving mutation is not a failing test
— it is a hole, with a name and a reproduction.**

Run it signed, or half of it proves nothing:

```bash
openssl genpkey -algorithm ed25519 -out release.pem
openssl pkey -in release.pem -pubout -out release.pem.pub
STEM_CELL_SIGNING_KEY=$PWD/release.pem npm run mutations
```

Unsigned, the content hashes are never refreshed after a mutation, so the health mutations trip
verification first. That is reported honestly — `caught earlier, by verify` — and it means the health
gate itself went unexercised.

**cleanroom** proves the machine can be empty. It does not prove the release is good — that is what
`accept.sh` inside it checks, and nine of its checks are still PENDING because the cells they need have
not been ported. Its own README lists the three things it found on its first two v3 attempts; two of
them were defects in the instruments rather than in the organism.

Three rules keep the mutation suite from flattering us:

- **caught earlier is caught.** A mutation refused by a stricter gate than expected is refused.
- **signature mutations are skipped without a key**, never counted as passing. "Nothing to strip" is
  not evidence that stripping would be caught.
- **a control run first.** The health mutations need a cartridge switched on, and a switched-on
  cartridge can be red for reasons that have nothing to do with the mutation. If an undamaged release
  is not healthy on this machine, the health mutations are reported as unjudgeable and the run fails.

**stress** refuses to prove that the organism survives a bad machine — nothing survives a full disk.
It proves that each failure is LOUD and BOUNDED: an error reaches a caller, no message is reported as
settled that was not, no retry loop is unbounded, no lease freezes forever, and nothing outside happens
twice. Six scenarios, each one a thing that has happened to somebody's server:

| Scenario | What it does | What would make it fail |
|---|---|---|
| `late-copy` | two real processes; one goes slow past its own lease while alive | the late copy settling work the other now owns |
| `sqlite-busy` | 12 processes × 150 ops on one spool file | `busy_timeout = 5000` not swallowing the contention |
| `poison-budget` | a message whose step always throws, with a model that charges | an unbounded retry loop, or a burn past `maxAttempts × cost` |
| `killed-anywhere` | a real worker process gets SIGKILL before and after each of its writes, one life per moment (2026-12-23) | a letter sent twice, a message lost, a paid call nobody counted |
| `disk-full` | `PRAGMA max_page_count` + a `ulimit -f` write probe | a write silently accepted, or owed work lost |
| `clock-backwards` | an hour into the past, across two connections on one file | a lease frozen — or shortened, which is theft |

Two rules it borrows and one it adds:

- **unjudgeable is not green.** A scenario the machine could not run says so and is counted separately.
- **what is simulated says so, in the report line.** `disk-full` cannot fill a real partition without
  root; it says that every time it runs, next to the result, not in a comment somebody will not read.
- **real processes wherever the claim is about two programs.** The first `late-copy` used `spawnSync`,
  so the parent could not overlap with the child, so the message was never actually stolen and the
  scenario passed a race it had made impossible. A concurrency test that cannot fail is decoration.

## The order they are meant to be run in

Mutations are cheap and deterministic: run them on every change that touches packing, landing, health
or a manifest. The clean room is a minute and runs before anything ships. A seed run is money and time;
it runs when the brief changed, or when there is something new for the seed to build.
