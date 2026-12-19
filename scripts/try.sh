#!/usr/bin/env bash
# One command to see Stem Cell work: two workers pass a message through the queue.
# Uses a throwaway instance in a temp folder, needs no model, no keys, no network.
# Prints a few lines; exit code 0 means it works on this machine.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -d node_modules ] || npm install --no-audit --no-fund --silent >/dev/null
export STEM_CELL_INSTANCE="$(mktemp -d)"
cli() { npx tsx scripts/stem-cell.ts "$@"; }

echo "instance: $STEM_CELL_INSTANCE"
cli run crm-gather | head -1          # worker 1 runs and puts task.crm.gathered on the queue
cli pump crm-view | grep -v '^$'      # worker 2 takes it from the queue by itself
ls "$STEM_CELL_INSTANCE/out/cells/crm-view/" | grep -q crm.html
echo "ok: crm-gather -> queue -> crm-view; page at $STEM_CELL_INSTANCE/out/cells/crm-view/crm.html"
