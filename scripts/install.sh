#!/bin/sh
# Stem Cell @VERSION@: one command on a Linux machine of your own.
#
#   curl -fsSL @LATEST@/install.sh | sh
#
# The same command later brings the newer version. No root is needed, and nothing outside your home folder is touched:
#
#   ~/stem-cell                 the program, and in state/ everything that is yours
#   ~/.local/bin/stem-cell      the command
#   ~/.config/systemd/user      so that it starts with the machine
#
# What it downloads is compared with the sums below before it is used. Choices, all optional:
#
#   … | sh -s -- --no-questions --no-start
#   … | STEM_CELL_HOME=/another/folder sh
#
# How to remove it: docs/GUIDE.md, section 1.
set -eu

VERSION='@VERSION@'
PACKAGE_SUM='@PACKAGE_SUM@'
MANIFEST_SUM='@MANIFEST_SUM@'
KEY='@KEY@'
FROM="${STEM_CELL_FROM:-@FROM@}"

# Used when this machine has no node that would do. The sums are from https://nodejs.org/dist/v<version>/SHASUMS256.txt
# Node 26 wants libatomic, which a small server does not have (tried on Ubuntu 24.04, 2026-12-23). 24 does not.
NODE_VERSION='24.24.0'
NODE_SUM_x64='dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937'
NODE_SUM_arm64='b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8'
NODE_FROM="${STEM_CELL_NODE_FROM:-https://nodejs.org/dist}"

say() { printf '· %s\n' "$*"; }
stop() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }

# address, file, sum
fetch() {
  if has curl; then
    curl -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1" || stop "could not download $1"
  else
    wget -q -O "$2" "$1" || stop "could not download $1"
  fi
  printf '%s  %s\n' "$3" "$2" | sha256sum -c - >/dev/null 2>&1 ||
    stop "$1 is not the file this installer was made for: its sum is another one. Nothing was installed"
}

new_enough() { "$1" -e 'const [a, b] = process.versions.node.split("."); process.exit(+a > 22 || (+a === 22 && +b >= 13) ? 0 : 1)' 2>/dev/null; }

# A node under home belongs to a version manager and goes away with its next change; one from a snap has walls of its own.
node_of_the_system() {
  found=$(command -v node || true)
  case "$found" in '' | "$HOME"/* | /snap/*) return 1 ;; esac
  has npm && new_enough "$found"
}

bring_node() {
  node_of_the_system && return 0
  own="$TARGET/node/v$NODE_VERSION"
  if ! [ -x "$own/bin/node" ]; then
    case "$(uname -m)" in
      x86_64 | amd64) arch=x64 sum=$NODE_SUM_x64 ;;
      aarch64 | arm64) arch=arm64 sum=$NODE_SUM_arm64 ;;
      *) stop "there is no ready-made node for this processor ($(uname -m)). Install node 22.13 or newer and npm, and run this again" ;;
    esac
    if [ -n "$(find /lib -maxdepth 1 -name 'ld-musl-*' 2>/dev/null)" ]; then
      stop "this system has another C library (musl). Install node and npm from it (Alpine: apk add nodejs npm), and run this again"
    fi
    say "bringing node $NODE_VERSION, for Stem Cell only"
    fetch "$NODE_FROM/v$NODE_VERSION/node-v$NODE_VERSION-linux-$arch.tar.gz" "$WORK/node.tar.gz" "$sum"
    mkdir -p "$TARGET/node" "$WORK/node"
    tar -xzf "$WORK/node.tar.gz" -C "$WORK/node" --strip-components=1
    "$WORK/node/bin/node" --version >/dev/null 2>"$WORK/why" ||
      stop "node $NODE_VERSION does not start on this system: $(tail -n 1 "$WORK/why"). Install node 22.13 or newer and npm, and run this again"
    rm -rf "$own"
    mv "$WORK/node" "$own"
  fi
  ln -sfn "v$NODE_VERSION" "$TARGET/node/current"
  PATH="$TARGET/node/current/bin:$PATH"
  export PATH
}

main() {
  [ "$(uname -s)" = Linux ] || stop "Stem Cell installs on Linux. On Windows use WSL, on a Mac a Linux machine or container"
  [ -n "${HOME:-}" ] || stop "HOME is not set, so it is not clear where to install"
  for tool in tar gzip sha256sum mktemp find; do has "$tool" || stop "this needs $tool"; done
  has curl || has wget || stop "this needs curl or wget"

  TARGET="${STEM_CELL_HOME:-$HOME/stem-cell}"
  case "$TARGET" in /*) ;; *) stop "STEM_CELL_HOME has to be a whole path, from /" ;; esac
  if [ -d "$TARGET" ] && ! [ -d "$TARGET/releases" ] && ! [ -d "$TARGET/node" ] &&
    [ -n "$(find "$TARGET" -mindepth 1 -maxdepth 1 ! -name '.installing.*' | head -n 1)" ]; then
    stop "$TARGET holds something else. Choose another folder: … | STEM_CELL_HOME=/another/folder sh"
  fi
  mkdir -p "$TARGET"
  # not in /tmp: it can be small, and on some machines nothing in it may be started
  WORK=$(mktemp -d "$TARGET/.installing.XXXXXX")
  trap 'rm -rf "$WORK"' EXIT
  trap 'exit 130' INT TERM

  bring_node
  say "bringing Stem Cell $VERSION"
  fetch "$FROM/stem-cell-$VERSION.tar.gz" "$WORK/package.tar.gz" "$PACKAGE_SUM"
  fetch "$FROM/landing-$VERSION.json" "$WORK/manifest.json" "$MANIFEST_SUM"
  mkdir "$WORK/seed"
  tar -xzf "$WORK/package.tar.gz" -C "$WORK/seed"
  cd "$WORK/seed"
  npm ci --no-audit --no-fund --loglevel=error >"$WORK/npm.log" 2>&1 || {
    tail -n 20 "$WORK/npm.log" >&2
    stop "npm could not bring the libraries"
  }
  printf '%s' "$KEY" >"$WORK/key.pub"
  node --disable-warning=ExperimentalWarning --import tsx scripts/install.ts --target "$TARGET" --package "$WORK/package.tar.gz" --manifest "$WORK/manifest.json" --key "$WORK/key.pub" "$@"
}

# on the last line, so that a download cut short runs nothing
main "$@"
