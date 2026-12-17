#!/usr/bin/env bash
# The clean room driver — wipe, build, land, accept, in one command.
#
#   ./cleanroom.sh run            wipe → pack → up → land → accept   (the whole loop)
#   ./cleanroom.sh run --cold     …and drop the machine's npm cache too
#   ./cleanroom.sh up|land|accept|shell|wipe|logs
#
# The rule this exists to enforce: a landing is only real if it works on a machine wiped to zero.
# Anything fixed by hand inside the box is a lie the next attempt deletes. Every `run` is journalled
# under attempts/NNN/, and that log — what failed, and which line of the PLAN caused it — is the
# material the self-landing story is made of.
#
# This script runs on the developer's machine and may use bash. `accept.sh` may not: it runs inside the
# box, whose /bin/sh is dash, and in v2 two checks were testing the author's shell rather than the
# organism (`<(…)` and /dev/tcp are bash-isms).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
COMPOSE=(docker compose -f "$HERE/compose.yml")
ATTEMPTS="$HERE/attempts"
VERSION="$(node -p "require('$ROOT/package.json').version")"
TARBALL="stem-cell-$VERSION.tar.gz"
MANIFEST="landing-$VERSION.json"

log() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }
in_box() { "${COMPOSE[@]}" exec -T box "$@"; }

next_attempt() {
  mkdir -p "$ATTEMPTS"
  local n=1
  while [ -d "$ATTEMPTS/$(printf '%03d' "$n")" ]; do n=$((n + 1)); done
  printf '%03d' "$n"
}

cmd_wipe() {
  log "wipe — the organism volume goes, the machine goes"
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  if [ "${COLD:-0}" = "1" ]; then
    docker volume rm stem-cell-v3-cleanroom_npm-cache >/dev/null 2>&1 || true
    echo "  npm cache dropped too (cold)"
  fi
  echo "  clean"
}

cmd_pack() {
  log "pack — build the artifact on the host"
  # Signing is by environment, as in a release build. Without a key the package is unsigned and the
  # landing below says so out loud rather than pretending origin was checked.
  (cd "$ROOT" && npx tsx scripts/pack.ts --out "$ROOT/dist")
}

cmd_up() {
  log "up — a machine that has never seen this organism"
  "${COMPOSE[@]}" up -d
  # Checked, not assumed. `compose up` can report a failure and still leave this script running: a
  # piped `node --version | sed` hides the exit code, and bash disables errexit inside the `| tee`
  # pipeline below anyway. The first attempt in this room died of a port collision and then printed
  # twenty lines of "service box is not running" as if they were checks.
  if ! in_box true 2>/dev/null; then
    echo "  ✗ the box is not running — see the error above (a published port already in use is the usual one)"
    echo "    CLEANROOM_MAIL_API_PORT=<free port> ./cleanroom.sh run"
    exit 1
  fi
  in_box node --version | sed 's/^/  node /'
}

# A target's own say about which cartridges it runs, written into the instance's state — never into the
# package. This room has no Google credentials, so the cartridge that needs them is off here: the
# artifact is unchanged, the machine disagrees with it, and that is exactly what the config layers are
# for. One signed package, machines that disagree.
cmd_localconfig() {
  # Some cartridges need something this machine does not have: Google credentials, and a
  # knowledge-index to read. The PACKAGE is not touched — the target disagrees with it in its own
  # layer, which is the whole "one signed package, machines that disagree" claim, exercised rather
  # than asserted.
  #
  # THIS LIST IS THE MAINTENANCE COST OF THE CLEAN ROOM, and it is worth naming: a cell cut in two
  # inherits its parent's environment needs, and the copy is not in this list. `code-graph-query` was
  # cut out of `code-graph` on 2026-08-02 and turned the next run red for exactly that reason — it
  # wants `graphify` and a graph file, in a box that has neither. The clean room was right; the list
  # was stale. When a cell is split, ask whether the new half belongs here.
  in_box sh -c '
    mkdir -p /organism/state/out/config/cells
    for cell in day-brief:"no Google credentials on this machine" \
                day-collect:"no Google credentials on this machine" \
                doc-search:"no knowledge-index on this machine" \
                code-graph:"no knowledge-index on this machine" \
                code-graph-query:"no knowledge-index on this machine"; do
      name=${cell%%:*}; why=${cell#*:}
      printf "{\n  \"enabled\": false,\n  \"_why\": \"%s\"\n}\n" "$why" > /organism/state/out/config/cells/$name.json
    done
  '
  echo "  target-local config written (day-brief, day-collect, doc-search, code-graph, code-graph-query off here)"
}

cmd_land() {
  log "land — verify → install → health → switch → health, inside the box"
  cmd_localconfig
  # The box has no checkout, so the lander comes out of the package itself: unpack once into /stage to
  # get scripts/land.ts and a toolchain, then let IT verify and install the real release. A target that
  # needed our repository to land our package would not be a target.
  in_box sh -c "
    set -e
    rm -rf /stage && mkdir -p /stage
    tar -xzf /pkg/$TARBALL -C /stage
    cd /stage && npm install --no-audit --no-fund --silent
  "
  local landargs=(--package "/pkg/$TARBALL" --manifest "/pkg/$MANIFEST" --target /organism)
  if [ -n "${STEM_CELL_PUBLIC_KEY:-}" ]; then
    in_box mkdir -p /keys
    "${COMPOSE[@]}" cp "$STEM_CELL_PUBLIC_KEY" box:/keys/land.pub
    landargs+=(--key /keys/land.pub)
  else
    echo "  ⚠️  no STEM_CELL_PUBLIC_KEY — landing an unsigned package (dev mode, stated out loud)"
    landargs+=(--allow-unsigned)
  fi
  in_box sh -c "cd /stage && npx tsx scripts/land.ts $(printf '%s ' "${landargs[@]}")"
}

cmd_accept() {
  log "accept — the contract, run against what actually landed"
  "${COMPOSE[@]}" cp "$HERE/accept.sh" box:/accept.sh
  in_box chmod +x /accept.sh
  # /bin/sh on purpose: the contract must not depend on a shell the target might not have.
  in_box /bin/sh /accept.sh
}

cmd_shell() { "${COMPOSE[@]}" exec box bash; }
cmd_logs() { "${COMPOSE[@]}" logs "${@:-}"; }

cmd_run() {
  local n dir rc=0
  n="$(next_attempt)"
  dir="$ATTEMPTS/$n"
  mkdir -p "$dir"
  echo "📓 attempt $n → $dir"
  {
    echo "# attempt $n"
    echo "started:  $(date -Iseconds)"
    echo "organism: $VERSION"
    echo "commit:   $(cd "$ROOT" && git rev-parse --short HEAD 2>/dev/null || echo unknown)"
    echo "signed:   $([ -n "${STEM_CELL_SIGNING_KEY:-}" ] && echo yes || echo no)"
  } >"$dir/meta.txt"

  {
    cmd_wipe
    cmd_pack
    cmd_up
    cmd_land
    cmd_accept
  } 2>&1 | tee "$dir/run.log" || true
  # tee eats the exit code; recover it from the acceptance line rather than guessing
  if grep -q "^✅ acceptance" "$dir/run.log"; then rc=0; else rc=1; fi

  echo "finished: $(date -Iseconds)" >>"$dir/meta.txt"
  echo "result:   $([ "$rc" -eq 0 ] && echo GREEN || echo RED)" >>"$dir/meta.txt"
  if [ "$rc" -ne 0 ]; then
    cat <<EOF

📓 attempt $n is RED. Write into $dir/notes.md:
   · which check failed
   · which line of the PLAN caused it (not which line of code)
   · the plan change you made in response
   Then run again. Fixing it by hand inside the box does not count — the next wipe deletes the fix
   and the lie with it.
EOF
  fi
  return "$rc"
}

case "${1:-run}" in
run) shift || true; [ "${1:-}" = "--cold" ] && export COLD=1; cmd_run ;;
wipe) shift || true; [ "${1:-}" = "--cold" ] && export COLD=1; cmd_wipe ;;
pack) cmd_pack ;;
up) cmd_up ;;
land) cmd_land ;;
accept) cmd_accept ;;
shell) cmd_shell ;;
logs) shift || true; cmd_logs "$@" ;;
*)
  echo "usage: cleanroom.sh [run|wipe|pack|up|land|accept|shell|logs] [--cold]"
  exit 2
  ;;
esac
