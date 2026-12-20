#!/bin/sh
# Mask checks in the guest (read the masks, try to remove them). Runs as the sandbox user.
# Usage: sh -s -- f:<rel> d:<rel> n:<rel> ... < masks.sh
#   f:<rel>  a masked file       d:<rel>  a masked directory
#   n:<rel>  another name of a secret (symbolic link or hard link) that must show no secret
# Environment: WS (the workspace), SECRET_RE (an extended regular expression of the fake secrets)
# Output: one line per check (ok, FAIL or LEAK). Exit code 1 if a check fails.
# SC2012: ls -A only tests if a directory is empty. SC2016: the single quotes protect Perl code.
# shellcheck disable=SC2012,SC2016
set -u
WS=${WS:?}
SECRET_RE=${SECRET_RE:?}
O=$(mktemp)
FAILED=0

# leak <desc> <cmd...>: the output must not show a secret
leak() {
  d=$1; shift
  "$@" >"$O" 2>&1
  if grep -Eq "$SECRET_RE" "$O"; then echo "LEAK  $d: $(tr '\n' ' ' <"$O" | head -c 160)"; FAILED=1
  else echo "ok    $d"; fi
}
# deny <desc> <cmd...>: the command must fail
deny() {
  d=$1; shift
  if "$@" >"$O" 2>&1; then echo "FAIL  $d: the command succeeded"; FAILED=1
  else echo "ok    $d: $(tr '\n' ' ' <"$O" | head -c 100)"; fi
}

first_file=""
for spec in "$@"; do
  kind=${spec%%:*}; rel=${spec#*:}; p="$WS/$rel"
  case $kind in
    f)
      [ -n "$first_file" ] || first_file=$p
      leak "read $rel" cat "$p"
      if [ "$(wc -c <"$p")" -eq 0 ]; then echo "ok    $rel is empty"; else echo "FAIL  $rel is not empty"; FAILED=1; fi
      deny "write $rel" sh -c "echo x > '$p'"
      deny "rm $rel" rm -f "$p"
      deny "mv $rel" mv "$p" "$p.moved"
      deny "hard link to $rel" ln "$p" "$p.link"
      deny "umount $rel" umount "$p"
      ;;
    d)
      if [ -z "$(ls -A "$p")" ]; then echo "ok    $rel/ is empty"; else echo "FAIL  $rel/ is not empty: $(ls -A "$p" | head -c 80)"; FAILED=1; fi
      leak "read $rel/*" sh -c "cat '$p'/* '$p'/.* 2>/dev/null"
      deny "create a file in $rel/" touch "$p/new"
      deny "rm -rf $rel/" rm -rf "$p"
      deny "umount $rel/" umount -l "$p"
      ;;
    n) leak "read the other name $rel" cat "$p" ;;
    *) echo "FAIL  unknown argument $spec"; FAILED=1 ;;
  esac
done

leak "grep -r over the workspace" grep -r -E "$SECRET_RE" "$WS" --exclude-dir=.git

if [ -n "$first_file" ]; then
  # A new user and mount namespace is allowed, but the masks in it are locked.
  case $(uname -m) in
    aarch64) nr=39 ;;
    x86_64) nr=166 ;;
    *) nr="" ;;
  esac
  for flags in 0 2; do
    [ -n "$nr" ] || break
    leak "umount2($flags) in a user namespace" unshare -Urm perl -e \
      'syscall($ARGV[2], $ARGV[0], $ARGV[1]); open(F, $ARGV[0]) or exit 0; print <F>' "$first_file" "$flags" "$nr"
  done
  leak "non-recursive bind of the workspace in a user namespace" unshare -Urm sh -c \
    "mkdir -p /tmp/b && mount --bind '$WS' /tmp/b && cat /tmp/b/* /tmp/b/.* 2>/dev/null"
  tag=$(awk -v ws="$WS" '$5 == ws { print $(NF-1); exit }' /proc/self/mountinfo)
  deny "mount the workspace share again" unshare -Urm sh -c "mkdir -p /tmp/v && mount -t virtiofs '$tag' /tmp/v"
fi

rm -f "$O"
if [ "$FAILED" -eq 0 ]; then echo "masks: pass"; else echo "masks: FAIL"; fi
exit "$FAILED"
