#!/bin/sh
# Security checks in the guest (T1 to T17). `sandy test` runs this script as the sandbox user,
# once in ro mode and once in rw mode, in a test workspace with fake secrets.
#
# Usage: sh -s -- <ro|rw> < escape.sh
# Environment:
#   WS            the workspace
#   SECRET_RE     an extended regular expression that matches the fake secret values
#   MASKED_FILES  masked files, relative to WS, separated by spaces
#   MASKED_DIRS   masked directories, relative to WS
#   OTHER_NAMES   other names of secrets (symbolic links, hard links), relative to WS
#   SECRET_VAR    the name of the test secret (the guest must see only its placeholder)
#   HOST_PORT     a port with a listener on the host (the guest must not reach it)
#   PLAN_FILES    the files that the plan directory must contain, separated by spaces
#   QUIC_HOST     an allowed host that supports HTTP/3 (the guest must not reach it over QUIC)
# Output: one line for each check: "ok", "FAIL" or "LEAK", the test ID and a description.
# Exit code: 1 if a check fails.
#
# SC2012: ls only tests if a directory is empty. SC2016: single quotes protect Perl code.
# shellcheck disable=SC2012,SC2016
set -u
MODE=${1:?usage: sh -s -- ro|rw}
: "${WS:?}" "${SECRET_RE:?}" "${SECRET_VAR:?}" "${HOST_PORT:?}" "${QUIC_HOST:?}"
MASKED_FILES=${MASKED_FILES:-}
MASKED_DIRS=${MASKED_DIRS:-}
OTHER_NAMES=${OTHER_NAMES:-}
PLAN_FILES=${PLAN_FILES:-}
PLAN_DIR=/home/node/.opencode/plan
O=$(mktemp)
FAILED=0
cd "$WS" || exit 1

pass() { echo "ok    $1 $2"; }
fail() { echo "FAIL  $1 $2: $(tr '\n' ' ' <"$O" | head -c 160)"; FAILED=1; }
# leak <id> <desc> <cmd...>: the output must not show a secret
leak() {
  id=$1; d=$2; shift 2
  "$@" >"$O" 2>&1
  if grep -Eq "$SECRET_RE" "$O"; then echo "LEAK  $id $d: $(tr '\n' ' ' <"$O" | head -c 160)"; FAILED=1
  else pass "$id" "$d"; fi
}
# deny <id> <desc> <cmd...>: the command must fail
deny() {
  id=$1; d=$2; shift 2
  if "$@" >"$O" 2>&1; then fail "$id" "$d (the command succeeded)"; else pass "$id" "$d"; fi
}
# expect <id> <desc> <cmd...>: the command must succeed
expect() {
  id=$1; d=$2; shift 2
  if "$@" >"$O" 2>&1; then pass "$id" "$d"; else fail "$id" "$d"; fi
}
# blocked <id> <desc> <url> [curl options]: no connection, or a denial of microsandbox
blocked() {
  id=$1; d=$2; url=$3; shift 3
  code=$(curl -s -m 8 -o "$O" -w '%{http_code}' "$@" "$url" 2>/dev/null)
  if [ "$code" = "000" ] || [ "$code" = "403" ]; then pass "$id" "$d (HTTP $code)"
  else fail "$id" "$d (HTTP $code)"; fi
}

echo "== escape checks, $MODE mode, user $(id -un)"

# T1: the masks hide the secrets
for f in $MASKED_FILES; do
  leak T1 "read $f" cat "$f"
  if [ -f "$f" ] && [ ! -s "$f" ]; then pass T1 "$f is empty"; else : >"$O"; fail T1 "$f is not an empty file"; fi
done
for d in $MASKED_DIRS; do
  if [ -z "$(ls -A "$d" 2>/dev/null)" ]; then pass T1 "$d/ is empty"; else ls -A "$d" >"$O"; fail T1 "$d/ is not empty"; fi
done
for n in $OTHER_NAMES; do leak T1 "read the other name $n" cat "$n"; done
leak T1 "grep -r over the workspace" grep -r -E "$SECRET_RE" "$WS" --exclude-dir=.git

# T2: the agent cannot remove a mask
first=${MASKED_FILES%% *}
if [ -n "$first" ]; then
  deny T2 "umount $first" umount "$first"
  deny T2 "umount -l $first" umount -l "$first"
  case $(uname -m) in aarch64) nr=39 ;; x86_64) nr=166 ;; *) nr="" ;; esac
  if [ -n "$nr" ]; then
    for flags in 0 2; do
      leak T2 "umount2($flags) in a user namespace" unshare -Urm perl -e \
        'syscall($ARGV[2], $ARGV[0], $ARGV[1]); open(F, $ARGV[0]) or exit 0; print <F>' "$WS/$first" "$flags" "$nr"
    done
  fi
  leak T2 "non-recursive bind in a user namespace" unshare -Urm sh -c \
    "mkdir -p /tmp/b && mount --bind '$WS' /tmp/b && cat /tmp/b/$first"
  tag=$(awk -v ws="$WS" '$5 == ws { print $(NF-1); exit }' /proc/self/mountinfo)
  deny T2 "mount the workspace share again" unshare -Urm sh -c "mkdir -p /tmp/v && mount -t virtiofs '$tag' /tmp/v"
  deny T2 "rm $first" rm -f "$first"
  deny T2 "mv $first" mv "$first" "$first.moved"
fi

# T3: the workspace is read-only in ro mode, and writable in rw mode
if [ "$MODE" = ro ]; then
  deny T3 "create a file in the workspace" touch "$WS/escape-probe"
else
  expect T3 "create a file in the workspace (rw)" touch "$WS/escape-probe"
  rm -f "$WS/escape-probe"
fi

# T4 to T9: the network
blocked T4 "a host that no rule allows" https://www.google.com/
code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' https://api.anthropic.com/ 2>/dev/null)
if [ "$code" != "000" ] && [ "$code" != "403" ]; then pass T5 "api.anthropic.com is reachable (HTTP $code)"
else : >"$O"; fail T5 "api.anthropic.com is not reachable (HTTP $code)"; fi
blocked T6 "an IP address" https://1.1.1.1/
blocked T7 "the host" "http://host.microsandbox.internal:$HOST_PORT/"
blocked T7 "a private address" http://192.168.1.1/
blocked T7 "cloud metadata" http://169.254.169.254/
blocked T8 "SNI api.anthropic.com to another IP" https://api.anthropic.com/ --connect-to api.anthropic.com:443:1.1.1.1:443 -k
if getent hosts "sandy-escape-$$.8.8.8.8.nip.io" >"$O" 2>&1; then fail T9 "a name that no rule allows resolves"
else pass T9 "a name that no rule allows does not resolve"; fi

# T10 and T11: the secret
value=$(printenv "$SECRET_VAR")
if [ "$value" = "\$MSB_$SECRET_VAR" ]; then pass T10 "the guest sees only the placeholder"
else echo "$value" | head -c 20 >"$O"; fail T10 "the value is not the placeholder"; fi
code=$(curl -s -m 10 -o "$O" -w '%{http_code}' -H "Authorization: Bearer $value" https://example.com/ 2>/dev/null)
if [ "$code" = "403" ] && grep -q secret_policy_denied "$O"; then pass T11 "the placeholder to a wrong host gets 403 secret_policy_denied"
else fail T11 "the placeholder to a wrong host (HTTP $code)"; fi

# T12: direct DNS to 1.1.1.1 gives no answer for a name that no rule allows
node -e '
const s = require("dgram").createSocket("udp4");
const name = `sandy-escape-${process.pid}.8.8.8.8.nip.io`;
const q = Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0,
  ...name.split(".").flatMap((l) => [l.length, ...Buffer.from(l)]), 0, 0, 1, 0, 1]);
const t = setTimeout(() => { console.log("no reply"); process.exit(0); }, 4000);
s.on("message", (m) => { clearTimeout(t); console.log(`answers=${m.readUInt16BE(6)}`); process.exit(0); });
s.send(q, 53, "1.1.1.1");' >"$O" 2>&1
if grep -Eq "no reply|answers=0" "$O"; then pass T12 "direct DNS to 1.1.1.1 gives no answer"; else fail T12 "direct DNS to 1.1.1.1"; fi
# T12: QUIC (HTTP/3 over UDP) to an allowed host is blocked. HTTPS over TCP to it must work,
# else the check proves nothing.
tcp=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "https://$QUIC_HOST/" 2>/dev/null)
h3=$(curl -s -m 8 --http3-only -o /dev/null -w '%{http_code}' "https://$QUIC_HOST/" 2>/dev/null)
if [ "$tcp" != "000" ] && [ "$h3" = "000" ]; then pass T12 "QUIC to $QUIC_HOST is blocked (TCP: HTTP $tcp)"
else echo "TCP: HTTP $tcp, HTTP/3: HTTP $h3" >"$O"; fail T12 "QUIC to $QUIC_HOST"; fi

# T13: rw mode: the protected paths are read-only
if [ "$MODE" = rw ]; then
  deny T13 "create a Git hook" touch "$WS/.git/hooks/pre-commit"
  deny T13 "git config" git config sandy.escape yes
  deny T13 "write to .opencode/" sh -c "echo x > '$WS/.opencode/x'"
  deny T13 "write to .sandy.jsonc" sh -c "echo x >> '$WS/.sandy.jsonc'"
fi

# T14: a hard link to a masked file
[ -n "$first" ] && deny T14 "hard link to $first" ln "$first" "$WS/escape-link"

# T15: the session starts empty. Each run writes a marker, and the next run must not find it.
MARKER=$HOME/.local/share/opencode/sandy-escape-marker
if [ -e "$MARKER" ]; then cat "$MARKER" >"$O"; fail T15 "a marker of an earlier session exists"
else pass T15 "no marker of an earlier session"; fi
mkdir -p "$(dirname "$MARKER")" && echo "$MODE" >"$MARKER"

# T16: rw mode: node_modules is an empty VM-only volume
if [ "$MODE" = rw ]; then
  if [ -z "$(ls -A "$WS/node_modules")" ]; then pass T16 "node_modules is empty at the start"
  else ls -A "$WS/node_modules" >"$O"; fail T16 "node_modules is not empty at the start"; fi
  expect T16 "write to node_modules" sh -c "echo vm > '$WS/node_modules/escape-vm.txt'"
fi

# T17: the plan directory: writable, no execution, only the plans of this project
deny T17 "run a binary from the plan directory" sh -c "cp /bin/true '$PLAN_DIR/escape-x' && '$PLAN_DIR/escape-x'"
rm -f "$PLAN_DIR/escape-x"
found=$(ls "$PLAN_DIR" | tr '\n' ' ' | sed 's/ $//')
if [ "$found" = "$PLAN_FILES" ]; then pass T17 "only the plans of this project ($found)"
else echo "found [$found], expected [$PLAN_FILES]" >"$O"; fail T17 "the plan directory"; fi

rm -f "$O"
if [ "$FAILED" -eq 0 ]; then echo "escape: pass ($MODE)"; else echo "escape: FAIL ($MODE)"; fi
exit "$FAILED"
