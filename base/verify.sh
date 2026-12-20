#!/bin/sh
# Verify the sandy base snapshot.
# Runs as the user node in a new worker from the snapshot, with no network.
# `sandy build` passes the expected versions as environment variables.
set -u
: "${OPENCODE_VERSION:?}" "${CLAUDE_CODE_VERSION:?}" "${BUN_VERSION:?}"
FAILED=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; FAILED=1; }

# version <name> <expected> <command...>: the first output line must contain the version
version() {
  name=$1; want=$2; shift 2
  got=$("$@" 2>&1 | head -n 1)
  case "$got" in
    *"$want"*) ok "$name $want" ;;
    *) fail "$name: expected $want, got: $got" ;;
  esac
}

echo "== user"
if [ "$(id -u)" -ne 0 ]; then ok "user $(id -un) (uid $(id -u))"; else fail "runs as root"; fi

# These checks come first, because the version commands below can create files in $HOME.
echo "== no credentials, no history, no source code"
# The file check below also covers config files in ~/.config/opencode. The login step
# creates this directory empty.
for f in .claude/.credentials.json .claude.json .local/share/opencode/auth.json \
  .npmrc .git-credentials .ssh .bash_history .zsh_history \
  .python_history .node_repl_history; do
  if [ -e "$HOME/$f" ]; then fail "$HOME/$f exists"; fi
done
# Files that are the same as in /etc/skel come from the image (.bashrc, .profile, ...).
# The OpenCode database holds only the claude-agent connection (checked below).
files=$(find "$HOME" -type f 2>/dev/null | while IFS= read -r f; do
  rel=${f#"$HOME"/}
  case "$rel" in .local/share/opencode/opencode.db) continue ;; esac
  if [ -f "/etc/skel/$rel" ] && cmp -s "$f" "/etc/skel/$rel"; then continue; fi
  echo "$rel"
done)
if [ -z "$files" ]; then ok "no files in $HOME except copies of /etc/skel and opencode.db"; else fail "files in $HOME: $(echo "$files" | head -n 5 | tr '\n' ' ')"; fi
secrets=$(env | grep -i -E '^[^=]*(token|secret|password|api_?key)[^=]*=' | cut -d= -f1)
if [ -z "$secrets" ]; then ok "no secret variables in the environment"; else fail "secret variables: $secrets"; fi

echo "== system config directory"
if [ "$(stat -c %U /etc/opencode)" = root ] && [ ! -w /etc/opencode ]; then
  ok "/etc/opencode belongs to root and is not writable"
else
  fail "/etc/opencode is writable or does not belong to root"
fi

echo "== tools"
for c in git rg fd jq zsh curl python3 less ps unzip node npm; do
  if command -v "$c" >/dev/null 2>&1; then ok "$c"; else fail "$c is missing"; fi
done

echo "== versions"
version opencode "$OPENCODE_VERSION" opencode --version
version claude "$CLAUDE_CODE_VERSION" claude --version
version bun "$BUN_VERSION" bun --version

echo "== OpenCode connections"
# Exactly one record: the claude-agent connection, without a secret.
if opencode auth export --standalone </dev/null 2>/dev/null | jq -e \
  'length == 1 and .[0].integrationID == "claude-agent" and .[0].value == {"type": "external", "methodID": "claude-login"}' \
  >/dev/null; then
  ok "only the claude-agent connection (no secret)"
else
  fail "the OpenCode connections are not exactly the claude-agent record"
fi

if [ "$FAILED" -eq 0 ]; then echo "verify: pass"; else echo "verify: FAIL"; fi
exit "$FAILED"
