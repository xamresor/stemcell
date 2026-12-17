#!/bin/sh
# ACCEPTANCE — the definition of "it works", as a program.
#
# This file is the contract. A seed agent may READ it as the specification and may NOT modify it: a run
# that grades itself proves nothing (invariant 4). It runs INSIDE the clean room, against the landed
# release at $ORGANISM/current — never against a developer's checkout.
#
# POSIX sh, and that is not tidiness. In v2 two checks were quietly testing the author's shell rather
# than the organism — `<(…)` and /dev/tcp are bash-isms, the box's /bin/sh is dash — so both passed on
# the workstation and failed in the room. No arrays, no pipefail, no process substitution here; the TCP
# probes use node, which the release needs anyway.
#
# Exit 0 = every applicable check passed. Checks that need cells nobody has built yet are printed as
# PENDING and are never counted as passes — a shrinking PENDING list is the progress bar.
set -u

ORGANISM="${ORGANISM:-/organism}"
CURRENT="$ORGANISM/current"
pass=0
fail=0
failed=""

check() { # check <name> <command...>
  name="$1"
  shift
  if output=$("$@" 2>&1); then
    printf '  ✅ %s\n' "$name"
    pass=$((pass + 1))
  else
    printf '  ❌ %s\n%s\n' "$name" "$(printf '%s\n' "$output" | tail -12 | sed 's/^/       /')"
    fail=$((fail + 1))
    failed="$failed $name"
  fi
}

expect_exit() { # expect_exit <name> <code> <command...>
  name="$1"
  want="$2"
  shift 2
  output=$("$@" 2>&1)
  got=$?
  if [ "$got" -eq "$want" ]; then
    printf '  ✅ %s (exit %s)\n' "$name" "$got"
    pass=$((pass + 1))
  else
    printf '  ❌ %s — wanted exit %s, got %s\n%s\n' "$name" "$want" "$got" "$(printf '%s\n' "$output" | tail -8 | sed 's/^/       /')"
    fail=$((fail + 1))
    failed="$failed $name"
  fi
}

printf '🧪 acceptance · %s\n' "$CURRENT"
[ -L "$CURRENT" ] || { echo "  ❌ no current release — nothing was landed"; exit 1; }
cd "$CURRENT" || exit 1
CLI="npx tsx scripts/stem-cell.ts"
TARBALL=$(ls /pkg/*.tar.gz 2>/dev/null | head -1)

echo "— the release itself —"
check "tests (every package)" sh -c 'npm test --silent'
check "typecheck (every package)" sh -c 'npm run typecheck --silent'
check "organism health" sh -c "$CLI health"
check "registry not stale" sh -c "npx tsx scripts/gen-catalog.ts --check"

echo "— the pulse (the organism can be told 'now') —"
# Assert DELIVERY, not that the CLI ran. In v2 this check passed for a year while delivering nothing,
# because it was run with --allow-orphan: it proved the process exited, which is not the claim.
#
# It names the consumer on purpose, and that is why it went red on 2026-08-03: `task.brief.due` used to
# wake `day-brief`, and after the cut it wakes `day-collect` — the Google rail, which is the half that
# should be woken by a clock. A check that asked "did SOMEBODY get it" would have stayed green through a
# rewiring, which is the whole thing it exists to catch. Delivery does not depend on `enabled`: the
# contact rule is produces[] ∩ consumes[], so a cartridge switched off on this machine still receives.
check "tick reaches a real consumer" sh -c "$CLI tick task.brief.due --period none | grep -q 'delivered day-collect'"
# A type nobody consumes is a renamed wire or a typo in a cron line, and it is otherwise invisible:
# the command succeeds and nothing runs.
expect_exit "tick nobody consumes is loud" 3 sh -c "$CLI tick task.nobody.listens --period none"
check "same bucket = same tick" sh -c "
  set -e
  $CLI tick task.brief.due --period day >/dev/null
  $CLI tick task.brief.due --period day | grep -q 'already had it this bucket'
"

echo "— boundaries —"
# The ARTIFACT is judged here, not the running release: out/ appears the moment anything runs. And it is
# read out of the tarball rather than a directory, because the tarball is what would be shipped.
check "no secrets in the artifact" sh -c "! tar -tzf '$TARBALL' | grep -qE '(^|/)\.env'"
check "no client data in the artifact" sh -c "! tar -tzf '$TARBALL' | grep -qE '\.sqlite|events\.jsonl|/runs/'"
# The finding that justified the whole room: state inside a release means an upgrade silently starts a
# new life — empty spool, empty journal, no memory of anything queued a minute ago.
check "state outlives the release" sh -c 'test -L out && readlink out | grep -q "/state/out$"'
# the journal is a SQLite store now; the old file name stays in the check because an instance that
# predates the switch still has one, and either of them outside the target is the same mistake
check "nothing written outside the target" sh -c '! find / -maxdepth 2 \( -name "events.jsonl" -o -name "events.sqlite" \) -not -path "/organism/*" 2>/dev/null | grep -q .'

echo "— the room's own plumbing —"
# node, not /dev/tcp: the box runs dash, and a probe that depends on the shell is a probe that lies.
tcp_probe() { # tcp_probe host port expect
  node -e '
    const [host, port, expect] = process.argv.slice(1);
    const s = require("net").createConnection({ host, port: +port }, () => {});
    let greeting = "";
    s.setTimeout(5000, () => { console.error(`timeout, got: ${JSON.stringify(greeting)}`); process.exit(1); });
    // read until the first line ends — a greeting can arrive in several chunks
    s.on("data", (d) => {
      greeting += d.toString();
      if (!greeting.includes("\n")) return;
      s.end();
      if (greeting.includes(expect)) process.exit(0);
      console.error(greeting.trim());
      process.exit(1);
    });
    s.once("error", (e) => { console.error(String(e)); process.exit(1); });
  ' "$1" "$2" "$3"
}
# The defaults are GreenMail's real ports rather than compose's environment: a check that only passes
# because the compose file happened to export the right variable lies the first time it is run any
# other way.
check "mail server reachable (SMTP)" tcp_probe "${SMTP_HOST:-mail}" "${SMTP_PORT:-3025}" "220"
check "mail server reachable (IMAP)" tcp_probe "${IMAP_HOST:-mail}" "${IMAP_PORT:-3143}" "OK"

cat <<'PENDING'
— PENDING: needs cells nobody has ported yet (never counted as passes) —
  ⏳ email → card          (email-gateway + contact-intake)
  ⏳ honesty rule          (junk mail leaves no card)
  ⏳ reminder fires        (overdue next_action_date → outgoing mail)
  ⏳ dashboard             (client → mandates → candidates entry)
  ⏳ statistics            (zero-LLM projection: stage conversion, disqualify_reason, durations)
  ⏳ weekly digest         (one mail per week tick)
  ⏳ deal pipeline         (client stages + meeting counter)
  ⏳ budget cap respected  (an AI-backed cell refuses past its ceiling)
  ⏳ redelivery is safe    (the same mail twice makes one card)
PENDING

echo
if [ "$fail" -eq 0 ]; then
  printf '✅ acceptance: %s passed, 0 failed\n' "$pass"
  exit 0
fi
printf '❌ acceptance: %s passed, %s failed —%s\n' "$pass" "$fail" "$failed"
exit 1
