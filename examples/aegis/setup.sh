#!/usr/bin/env bash
# Installs Aegis (MIT, github.com/Christianlamas062/aegis-action-firewall) at one pinned commit into a
# Python environment of its own. Needs git, python3 >= 3.11 and either uv or python3-venv. Prints the python.
set -euo pipefail
PIN=a30b10e40ad7763f17aaf6742e1434e5c4058e3a
DIR="${1:-${XDG_CACHE_HOME:-$HOME/.cache}/stem-cell-aegis-example-${PIN:0:12}}"
SRC="git+https://github.com/Christianlamas062/aegis-action-firewall@$PIN"
installer() { command -v uv >/dev/null || "$DIR/bin/python" -I -c "import pip" 2>/dev/null; }
if ! "$DIR/bin/python" -I -c "" 2>/dev/null || ! installer; then
  if command -v uv >/dev/null; then uv venv -q --clear "$DIR" >&2; else python3 -m venv --clear "$DIR" >&2; fi
fi
# Importable is not enough: the installed code must be this very commit.
pinned() {
  "$DIR/bin/python" -I - "$PIN" 2>/dev/null <<'PY'
import json, sys, aegis_firewall.pipeline
from importlib.metadata import distribution
info = json.loads(distribution("aegis-action-firewall").read_text("direct_url.json"))
sys.exit(info["vcs_info"]["commit_id"] != sys.argv[1])
PY
}
if ! pinned; then
  if command -v uv >/dev/null; then uv pip install -q --reinstall --python "$DIR/bin/python" "$SRC" >&2
  else "$DIR/bin/python" -m pip install -q --force-reinstall "$SRC" >&2; fi
  pinned || { echo "Aegis at $PIN could not be installed into $DIR" >&2; exit 1; }
fi
echo "$DIR/bin/python"
