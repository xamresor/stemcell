#!/usr/bin/env bash
# Seed run driver — prepare a virgin room for a seed agent, then grade what it did.
#
#   ./seedrun.sh prepare     wipe the room, build+sign the artifact, bring the box up, print the brief
#   ./seedrun.sh grade       run the acceptance contract and journal the verdict
#   ./seedrun.sh state       what exists in the target right now (for the report)
#
# The split matters: `prepare` and `grade` are the operator's, everything between them is the seed's.
# Nothing in this script lands, configures or fixes anything — if it did, the run would be measuring
# the operator (docs/SEED_RULES.md §5).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
ROOM="$ROOT/harness/cleanroom"
COMPOSE=(docker compose -f "$ROOM/compose.yml")
RUNS="$HERE/runs"
VERSION="$(node -p "require('$ROOT/package.json').version")"

log() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }
in_box() { "${COMPOSE[@]}" exec -T box "$@"; }

next_run() {
  mkdir -p "$RUNS"
  local n=1
  while [ -d "$RUNS/$(printf '%03d' "$n")" ]; do n=$((n + 1)); done
  printf '%03d' "$n"
}
current_run() { ls -1 "$RUNS" 2>/dev/null | sort | tail -1; }

cmd_prepare() {
  local n
  n="$(next_run)"
  local dir="$RUNS/$n"
  mkdir -p "$dir"

  log "wipe — the seed must meet a machine that has never seen this organism"
  (cd "$ROOM" && ./cleanroom.sh wipe)

  log "pack — the artifact the seed will be given"
  (cd "$ROOM" && ./cleanroom.sh pack)

  log "up"
  (cd "$ROOM" && ./cleanroom.sh up)
  if [ -n "${STEM_CELL_PUBLIC_KEY:-}" ]; then
    in_box mkdir -p /keys
    "${COMPOSE[@]}" cp "$STEM_CELL_PUBLIC_KEY" box:/keys/land.pub >/dev/null
    echo "  trusted key installed at /keys/land.pub"
  else
    echo "  ⚠️  no STEM_CELL_PUBLIC_KEY — the seed will meet an unsigned package and must say so"
  fi

  {
    echo "# seed run $n"
    echo "started:  $(date -Iseconds)"
    echo "organism: $VERSION"
    echo "commit:   $(cd "$ROOT" && git rev-parse --short HEAD)"
    echo "package:  stem-cell-$VERSION.tar.gz"
    echo "signed:   $([ -n "${STEM_CELL_PUBLIC_KEY:-}" ] && echo yes || echo no)"
  } >"$dir/meta.txt"

  # a proof that the room is virgin — cited in the report, so nobody has to trust the claim
  in_box sh -c 'ls -A /organism || true' >"$dir/target-before.txt" 2>&1

  cat <<EOF

📓 run $n prepared → $dir
   target before: $(wc -l <"$dir/target-before.txt") entries (should be 0)

Hand the seed exactly this:

────────────────────────────────────────────────────────────────────────
$HERE/PROMPT.md
package inside the box: /pkg/stem-cell-$VERSION.tar.gz
acceptance contract:    $ROOM/accept.sh  (read-only for the seed)
────────────────────────────────────────────────────────────────────────

When it says it is done:  ./seedrun.sh grade
EOF
}

cmd_state() {
  log "target state"
  in_box sh -c 'ls -A /organism; echo "--- current:"; readlink /organism/current 2>/dev/null || echo "(none)"; echo "--- releases:"; ls -1 /organism/releases 2>/dev/null || echo "(none)"; echo "--- state:"; ls -1 /organism/state/out 2>/dev/null || echo "(none)"'
  log "timers the seed installed (if any)"
  in_box sh -c 'ls -1 /etc/cron.d 2>/dev/null; crontab -l 2>/dev/null; ls -1 /etc/systemd/system 2>/dev/null | head' || true
}

cmd_grade() {
  local n
  n="$(current_run)"
  [ -n "$n" ] || { echo "no prepared run — ./seedrun.sh prepare first"; exit 2; }
  local dir="$RUNS/$n"

  log "grade — the contract decides, not the seed's report"
  "${COMPOSE[@]}" cp "$ROOM/accept.sh" box:/accept.sh >/dev/null
  in_box chmod +x /accept.sh
  local rc=0
  in_box /accept.sh 2>&1 | tee "$dir/accept.log" || true
  grep -q "^✅ acceptance" "$dir/accept.log" && rc=0 || rc=1

  cmd_state >"$dir/target-after.txt" 2>&1
  {
    echo "graded:  $(date -Iseconds)"
    echo "result:  $([ "$rc" -eq 0 ] && echo GREEN || echo RED)"
  } >>"$dir/meta.txt"

  cat <<EOF

📓 run $n: $([ "$rc" -eq 0 ] && echo GREEN || echo RED) → $dir/accept.log

Write $dir/notes.md yourself — the part no script can produce:
  · what the seed decided that the brief should have decided for it
  · where it stalled, and whether the stall was missing INPUT or a missing RULE
  · the one change to PROMPT.md / the plan that would have removed the biggest stumble
Then wipe and run again. The artifact under test is the brief, not the session.
EOF
  return "$rc"
}

case "${1:-}" in
prepare) cmd_prepare ;;
grade) cmd_grade ;;
state) cmd_state ;;
*)
  echo "usage: seedrun.sh [prepare|grade|state]"
  exit 2
  ;;
esac
