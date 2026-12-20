#!/bin/sh
# Install sandy for the current user, with one immutable copy for each version:
#
#   <data>/sandy/versions/<version>/sandy        the binary of one commit
#   <bin>/sandy -> <data>/sandy/versions/<version>/sandy
#
# The link points outside the repository. Thus a session in this repository cannot change the
# installed command. Run this script from the root of the repository (the justfile does this).
#
# Usage:
#   install.sh check              Stop if the build inputs have uncommitted changes
#   install.sh install <binary>   Install the binary as the version of HEAD and switch the link
#   install.sh list               List the installed versions (* marks the active version)
#   install.sh use <version>      Switch the link to an installed version
#   install.sh uninstall          Remove the link and all installed versions
#
# Environment:
#   SANDY_BIN_DIR      The directory of the link (default: ~/.local/bin)
#   XDG_DATA_HOME      The data directory (default: ~/.local/share)
#   SANDY_ALLOW_DIRTY  1: also install uncommitted changes. The version gets a -dirty suffix.
#   SANDY_KEEP         The number of versions to keep (default: 3)
set -eu

BIN_DIR=${SANDY_BIN_DIR:-$HOME/.local/bin}
VERSIONS=${XDG_DATA_HOME:-$HOME/.local/share}/sandy/versions
LINK=$BIN_DIR/sandy
KEEP=${SANDY_KEEP:-3}
# The files that go into the binary
INPUTS="src base defaults tests/escape.sh package.json bun.lock tsconfig.json bunfig.toml"

die() {
  echo "install: $*" >&2
  exit 1
}

# True if a build input has a change that is not committed (also a new file).
dirty() {
  # shellcheck disable=SC2086 # INPUTS is a list of paths
  [ -n "$(git status --porcelain --untracked-files=all -- $INPUTS)" ]
}

check() {
  git rev-parse --verify --quiet HEAD >/dev/null || die "the repository has no commit"
  if dirty && [ "${SANDY_ALLOW_DIRTY:-}" != 1 ]; then
    # shellcheck disable=SC2086
    git status --short --untracked-files=all -- $INPUTS >&2
    die "these build inputs have uncommitted changes. Commit them, or set SANDY_ALLOW_DIRTY=1."
  fi
}

version() {
  v=$(git rev-parse --short=12 HEAD)
  if dirty; then v="$v-dirty-$(date +%Y%m%d-%H%M%S)"; fi
  echo "$v"
}

# True if the link exists and points into the versions directory.
managed_link() {
  [ -L "$LINK" ] || return 1
  case $(readlink "$LINK") in
    "$VERSIONS"/*) return 0 ;;
    *) return 1 ;;
  esac
}

# Stop if the link path holds something that this script did not make.
check_link() {
  if [ -e "$LINK" ] || [ -L "$LINK" ]; then
    managed_link || die "$LINK exists, but this script did not make it. Look at it, and remove it first."
  fi
}

current() {
  if managed_link; then basename "$(dirname "$(readlink "$LINK")")"; fi
}

# Point the link to a version. A new link replaces the old one with a rename, so the command
# is never missing.
switch_to() {
  mkdir -p "$BIN_DIR"
  ln -s "$VERSIONS/$1/sandy" "$BIN_DIR/.sandy.$$"
  mv -f "$BIN_DIR/.sandy.$$" "$LINK"
  touch "$VERSIONS/$1"
  echo "install: $LINK -> $VERSIONS/$1/sandy"
}

# Keep the newest versions and the active version. Remove the others.
prune() {
  active=$(current)
  n=0
  # The version names contain only letters, digits and "-".
  # shellcheck disable=SC2012
  ls -t "$VERSIONS" | while IFS= read -r name; do
    n=$((n + 1))
    if [ "$n" -gt "$KEEP" ] && [ "$name" != "$active" ]; then
      rm -rf "${VERSIONS:?}/$name"
      echo "install: removed the old version $name"
    fi
  done
}

install_binary() {
  binary=${1:?usage: install.sh install <binary>}
  if [ ! -f "$binary" ] || [ ! -x "$binary" ]; then die "$binary is not an executable file"; fi
  check
  check_link
  v=$(version)
  mkdir -p "$VERSIONS"
  if [ -e "$VERSIONS/$v" ]; then
    echo "install: version $v is already installed"
  else
    # Copy to a temporary directory first, so that a version directory is always complete.
    tmp=$(mktemp -d "$VERSIONS/.tmp.XXXXXX")
    cp "$binary" "$tmp/sandy"
    chmod 0555 "$tmp/sandy"
    if ! "$tmp/sandy" --version >/dev/null; then
      rm -rf "$tmp"
      die "the copied binary does not run"
    fi
    mv "$tmp" "$VERSIONS/$v"
    echo "install: installed version $v"
  fi
  switch_to "$v"
  prune
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) echo "install: note: $BIN_DIR is not on your PATH" ;;
  esac
}

list() {
  if [ ! -d "$VERSIONS" ] || [ -z "$(ls "$VERSIONS")" ]; then
    echo "install: no installed versions"
    return
  fi
  active=$(current)
  # shellcheck disable=SC2012
  ls -t "$VERSIONS" | while IFS= read -r name; do
    if [ "$name" = "$active" ]; then echo "* $name"; else echo "  $name"; fi
  done
}

use_version() {
  v=${1:?usage: install.sh use <version>}
  case $v in
    */* | .*) die "$v is not a version name" ;;
  esac
  [ -x "$VERSIONS/$v/sandy" ] || die "version $v is not installed. See: just versions"
  check_link
  switch_to "$v"
}

uninstall() {
  check_link
  if [ -L "$LINK" ]; then
    rm -f "$LINK"
    echo "install: removed $LINK"
  fi
  rm -rf "$VERSIONS"
  echo "install: removed $VERSIONS"
  echo "install: your config, state, snapshots and Keychain entries stay."
}

command=${1:-}
[ $# -gt 0 ] && shift
case $command in
  check) check ;;
  install) install_binary "$@" ;;
  list) list ;;
  use) use_version "$@" ;;
  uninstall) uninstall ;;
  *) die "usage: install.sh check | install <binary> | list | use <version> | uninstall" ;;
esac
