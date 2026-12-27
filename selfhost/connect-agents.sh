#!/bin/bash
# Connects Claude Code and Hermes to the local Postiz: the MCP server and the
# social-queue skill. Safe to run again, for example after changing the API key.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=$(pwd)
KEY=$(sed -n 's/^POSTIZ_API_KEY=//p' .env)
URL=http://localhost:4007/api/mcp

if [ -z "$KEY" ] || ! curl -fsS -m 10 -H "Authorization: $KEY" http://localhost:4007/api/public/v1/is-connected >/dev/null; then
  echo "Set a working POSTIZ_API_KEY in .env first (Postiz > Settings > Developers)" >&2
  exit 1
fi

if command -v claude >/dev/null; then
  CLAUDE_HOME=${CLAUDE_CONFIG_DIR:-$HOME/.claude}
  claude mcp remove --scope user postiz >/dev/null 2>&1 || true
  claude mcp add --scope user --transport http postiz "$URL" --header "Authorization: Bearer $KEY" >/dev/null
  mkdir -p "$CLAUDE_HOME/skills"
  ln -sfn "$REPO/.claude/skills/social-queue" "$CLAUDE_HOME/skills/social-queue"
  echo "Claude Code: connected, start a new session to use it"
fi

if command -v hermes >/dev/null; then
  HERMES=${HERMES_HOME:-$HOME/.hermes}
  touch "$HERMES/.env"; chmod 600 "$HERMES/.env"
  if grep -q '^MCP_POSTIZ_API_KEY=' "$HERMES/.env"; then
    sed -i '' "s/^MCP_POSTIZ_API_KEY=.*/MCP_POSTIZ_API_KEY=$KEY/" "$HERMES/.env"
  else
    printf '\nMCP_POSTIZ_API_KEY=%s\n' "$KEY" >> "$HERMES/.env"
  fi
  # `hermes mcp add` tries the server before it fills in the key, so it saves
  # it as disabled; the second command turns it on
  if ! grep -q "url: $URL" "$HERMES/config.yaml" 2>/dev/null; then
    printf 'y\ny\ny\n' | hermes mcp add postiz --url "$URL" --auth header >/dev/null 2>&1 || true
  fi
  hermes config set mcp_servers.postiz.enabled true >/dev/null
  mkdir -p "$HERMES/skills"
  ln -sfn "$REPO/.claude/skills/social-queue" "$HERMES/skills/social-queue"
  hermes mcp test postiz 2>&1 | grep -q Connected || { echo "Hermes could not connect, see: hermes mcp test postiz" >&2; exit 1; }
  echo "Hermes: connected, restart its gateway to use it: hermes gateway restart"
fi
