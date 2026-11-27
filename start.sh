#!/usr/bin/env bash
# Start the local standalone web app on a fixed port, from any directory.
set -euo pipefail
umask 077

readonly TASK_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly TASK_STATE="$TASK_ROOT/.raft-standalone"
readonly TASK_PORT=5280
readonly TASK_URL="http://127.0.0.1:$TASK_PORT"
readonly TASK_PID_FILE="$TASK_STATE/server.pid"
readonly TASK_LOG="$TASK_STATE/server.log"

fail() {
  echo "Raft: $*" >&2
  exit 1
}

for TASK_COMMAND in node curl flock setsid ss; do
  command -v "$TASK_COMMAND" > /dev/null || fail "Required command missing: $TASK_COMMAND"
done
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' \
  || fail "Node.js 24 or newer is required; see .node-version."
[[ $# -eq 0 ]] || fail "Usage: $0 (fixed port: $TASK_PORT)"

mkdir -p "$TASK_STATE"
# Serialize launchers; do not pass the lock to the detached server.
exec 9> "$TASK_STATE/start.lock"
flock -n 9 || fail "Another launcher is running. Try again after it finishes."

TASK_PID=""
if [[ -f "$TASK_PID_FILE" ]]; then
  read -r TASK_PID < "$TASK_PID_FILE" || true
fi

owns_server() {
  [[ "$TASK_PID" =~ ^[1-9][0-9]*$ ]] || return 1
  kill -0 "$TASK_PID" 2>/dev/null || return 1
  [[ $(readlink "/proc/$TASK_PID/cwd" 2>/dev/null) == "$TASK_ROOT/packages/server" ]] || return 1
  [[ -r "/proc/$TASK_PID/cmdline" ]] || return 1
  local TASK_ARG
  while IFS= read -r -d '' TASK_ARG; do
    [[ "$TASK_ARG" == "src/standalone.ts" ]] && return 0
  done < "/proc/$TASK_PID/cmdline"
  return 1
}

ready() {
  [[ $(curl --noproxy '*' -fsS --max-time 2 "$TASK_URL/health" 2>/dev/null) == '{"status":"ok"}' ]]
}

if owns_server; then
  echo "Raft process already exists (PID $TASK_PID); checking $TASK_URL"
else
  # Fail on conflicts instead of choosing a random/free port or stopping its owner.
  [[ -z $(ss -H -ltn "( sport = :$TASK_PORT )") ]] \
    || fail "Port $TASK_PORT is occupied by another service. Free it and retry; the port will stay $TASK_PORT."
  [[ -d "$TASK_ROOT/packages/server/node_modules/@oxc-node/core" ]] \
    || fail "Dependencies are missing. Run pnpm install --frozen-lockfile first."
  [[ -f "$TASK_ROOT/packages/web/dist/index.html" && -f "$TASK_ROOT/packages/daemon/dist/standaloneRunner.js" ]] \
    || fail "Build artifacts are missing. Run pnpm standalone:build first."

  # Explicit values override inherited PORT / RAFT_STANDALONE_* variables.
  export RAFT_STANDALONE_PORT="$TASK_PORT"
  export RAFT_STANDALONE_DIR="$TASK_STATE"
  export RAFT_STANDALONE_WEB_DIST="$TASK_ROOT/packages/web/dist"
  cd "$TASK_ROOT/packages/server"
  nohup setsid node --import @oxc-node/core/register src/standalone.ts \
    >> "$TASK_LOG" 2>&1 < /dev/null 9>&- &
  TASK_PID=$!
  echo "$TASK_PID" > "$TASK_PID_FILE"
  echo "Starting Raft (PID $TASK_PID). Log: $TASK_LOG"
fi

for TASK_ATTEMPT in {1..90}; do
  if ! owns_server; then
    tail -50 "$TASK_LOG" >&2 || true
    fail "Server exited before becoming ready. Check $TASK_LOG"
  fi
  if ready; then
    echo "Raft is ready: $TASK_URL"
    exit 0
  fi
  sleep 1
done
fail "Server did not become ready within 90 attempts. Check $TASK_LOG before retrying."
