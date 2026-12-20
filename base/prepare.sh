#!/bin/sh
# Prepare the sandy base snapshot.
# Runs as root in the build sandbox, with open network and no secrets.
# `sandy build` passes the versions from base/versions.conf as environment variables,
# and copies the Claude Code release key to $CLAUDE_KEY before boot.
set -eu
: "${OPENCODE_VERSION:?}" "${CLAUDE_CODE_VERSION:?}" "${BUN_VERSION:?}"
CLAUDE_KEY=/etc/apt/keyrings/claude-code.asc
export DEBIAN_FRONTEND=noninteractive

echo "== system packages"
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git ripgrep fd-find jq less zsh procps python3 unzip
# Debian installs fd as fdfind.
ln -sf /usr/bin/fdfind /usr/local/bin/fd

echo "== Claude Code ${CLAUDE_CODE_VERSION} from the signed apt repository"
# Release key fingerprint: 31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE
test -s "$CLAUDE_KEY"
echo "deb [signed-by=$CLAUDE_KEY] https://downloads.claude.ai/claude-code/apt/latest latest main" \
  > /etc/apt/sources.list.d/claude-code.list
apt-get update
apt-get install -y --no-install-recommends "claude-code=${CLAUDE_CODE_VERSION}-1"
# Sessions have no access to the repository, so remove it.
rm -f /etc/apt/sources.list.d/claude-code.list
rm -rf /var/lib/apt/lists/*

echo "== OpenCode ${OPENCODE_VERSION} and Bun ${BUN_VERSION} from npm"
# npm checks the integrity hash from the registry for each package.
# The install scripts of both packages put the native binary in place. Allow only these two.
npm install -g --no-fund --no-audit --no-update-notifier \
  --allow-scripts=@opencode/cli,bun \
  "@opencode/cli@${OPENCODE_VERSION}" "bun@${BUN_VERSION}"
npm cache clean --force

echo "== directories"
# OpenCode loads agents, commands, skills and plugins from /etc/opencode.
# It must belong to root, so that the agent cannot add files.
install -d -o root -g root -m 0755 /etc/opencode
# Parents come first, because `install -d` makes missing parents owned by root.
for d in .cache .config .local .local/share .local/state .claude .opencode .opencode/plan; do
  install -d -o node -g node -m 0700 "/home/node/$d"
done

echo "== connect the claude-agent provider"
# Without this record, OpenCode offers no claude-agent model. The record holds no secret,
# only {"type":"external","methodID":"claude-login"}: Claude Code keeps the login, and each
# session gives Claude Code a placeholder token.
su node -s /bin/sh -c 'export HOME=/home/node; cd "$HOME" && opencode auth login claude-agent --standalone </dev/null'
# The login can start Claude Code, which writes its own state, also after opencode exits.
# Stop all processes of node first, then delete the state. Keep only opencode.db.
pkill -KILL -u node || true
sleep 1
# .claude.json* also matches the temporary files of an interrupted write.
rm -rf /home/node/.local/share/opencode/log /home/node/.claude.json* /home/node/.cache/claude-cli-nodejs
find /home/node/.claude -mindepth 1 -delete

echo "== cleanup"
rm -rf /root/.npm /root/.cache /root/.config /tmp/* /var/tmp/*

echo "== versions"
opencode --version
claude --version
bun --version
