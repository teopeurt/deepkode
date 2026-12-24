#!/usr/bin/env bash
# Start the Deepkode RC3 app with the FlowKit Elixir executor sidecar.
#
# Default (--tailnet): serve globally inside the tailnet at
#   https://<tailscale-hostname>:8443/
# through the already-supported Tailscale Serve HTTPS proxy -> 127.0.0.1:3081.
# This mode runs Deepkode in normal mode (DEEPKODE_LOCAL_MODE=0) because local
# mode explicitly refuses proxied/non-loopback requests.
#
# --local: run in Deepkode local directory mode on loopback only
#   http://127.0.0.1:3081/
# (local mode is not allowed through Tailscale/proxies by design).
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

MODE="tailnet"
REBUILD=0
usage() {
  cat <<'EOF'
Usage: scripts/run-flowkit-app.sh [--tailnet | --local] [--rebuild]

Starts:
  1. persistent PostgreSQL 16 container (deepkode-flowkit-pg) on 127.0.0.1:55432
  2. FlowKit Elixir executor sidecar (FlowkitExec.Service over Unix sockets)
  3. Deepkode RC3 on 127.0.0.1:3081 with FlowKit enabled

Options:
  --tailnet   default: expose via Tailscale Serve HTTPS 8443 to the tailnet.
              Uses DEEPKODE_LOCAL_MODE=0; local mode is loopback-only.
  --local     local directory mode, loopback only (not exposed on Tailscale).
  --rebuild   rebuild web/dist before starting.
  -h, --help  show this help.

Environment overrides:
  DEEPKODE_PORT=3081                  local Deepkode HTTP port
  FLOWKIT_TAILSCALE_HTTPS_PORT=8443   Tailscale Serve HTTPS port
  FLOWKIT_TAILSCALE_HOST=<name>       tailnet hostname (default: tailscale status)
  FLOWKIT_ELIXIR_DIR=/home/appadmin/workspace/flowkit-elixir-plan
  FLOWKIT_PG_PORT=55432               PostgreSQL host port
  FLOWKIT_PG_NAME=deepkode-flowkit-pg PostgreSQL container name
  FLOWKIT_RUNTIME_DIR=$HOME/.deepkode-flowkit (sockets, token, sidecar log)
  DEEPKODE_FS_ROOTS=$HOME/deepkode-workspaces (used only with --local)
EOF
}

while (($#)); do
  case "$1" in
    --tailnet) MODE="tailnet" ;;
    --local) MODE="local" ;;
    --rebuild) REBUILD=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

DEEPKODE_PORT="${DEEPKODE_PORT:-3081}"
FLOWKIT_ELIXIR_DIR="${FLOWKIT_ELIXIR_DIR:-/home/appadmin/workspace/flowkit-elixir-plan}"
FLOWKIT_PG_NAME="${FLOWKIT_PG_NAME:-deepkode-flowkit-pg}"
FLOWKIT_PG_PORT="${FLOWKIT_PG_PORT:-55432}"
FLOWKIT_RUNTIME_DIR="${FLOWKIT_RUNTIME_DIR:-$HOME/.deepkode-flowkit}"
FLOWKIT_SCHEMA="${FLOWKIT_SCHEMA:-flowkit_deepkode}"
FLOWKIT_TAILSCALE_HTTPS_PORT="${FLOWKIT_TAILSCALE_HTTPS_PORT:-8443}"

if [[ "$MODE" == "tailnet" && "${DEEPKODE_LOCAL_MODE:-0}" == "1" ]]; then
  echo "Refusing --tailnet with DEEPKODE_LOCAL_MODE=1: local directory mode is loopback-only and rejects proxied/non-loopback requests." >&2
  echo "Use --local for local mode on 127.0.0.1, or unset DEEPKODE_LOCAL_MODE for tailnet/global mode." >&2
  exit 2
fi

for cmd in docker mise openssl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Required command not found: $cmd" >&2; exit 1; }
done
[[ -d "$FLOWKIT_ELIXIR_DIR/apps/flowkit_exec" ]] || {
  echo "FlowKit Elixir repo not found: $FLOWKIT_ELIXIR_DIR" >&2; exit 1;
}

# A running Deepkode already on this port must be stopped explicitly; do not
# silently kill an unrelated engine from another checkout.
if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "(^|:)${DEEPKODE_PORT}$"; then
  echo "Port ${DEEPKODE_PORT} is already in use by another process." >&2
  echo "Stop it first or run with DEEPKODE_PORT=3082 (and update Tailscale Serve if needed)." >&2
  exit 1
fi

# ---------- persistent PostgreSQL 16 -----------------------------------------

if docker container inspect "$FLOWKIT_PG_NAME" >/dev/null 2>&1; then
  if [[ "$(docker inspect -f '{{.State.Running}}' "$FLOWKIT_PG_NAME")" != "true" ]]; then
    docker start "$FLOWKIT_PG_NAME" >/dev/null
  fi
else
  echo "[flowkit] creating persistent PostgreSQL 16 container $FLOWKIT_PG_NAME on 127.0.0.1:$FLOWKIT_PG_PORT"
  docker run -d \
    --name "$FLOWKIT_PG_NAME" \
    --restart unless-stopped \
    -p "127.0.0.1:${FLOWKIT_PG_PORT}:5432" \
    -e POSTGRES_HOST_AUTH_METHOD=trust \
    -v deepkode-flowkit-pgdata:/var/lib/postgresql/data \
    postgres:16 >/dev/null
fi

for _ in $(seq 1 60); do
  if docker exec "$FLOWKIT_PG_NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$FLOWKIT_PG_NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 || {
  echo "PostgreSQL container $FLOWKIT_PG_NAME failed to become ready" >&2; exit 1;
}

# ---------- shared runtime directory / tokens --------------------------------

install -d -m 700 "$FLOWKIT_RUNTIME_DIR"
TOKEN_FILE="$FLOWKIT_RUNTIME_DIR/activity.token"
if [[ ! -f "$TOKEN_FILE" ]]; then
  (umask 077; openssl rand -hex 32 > "$TOKEN_FILE")
fi
chmod 600 "$TOKEN_FILE"

export FLOWKIT_POSTGRES_URL="postgresql://postgres@127.0.0.1:${FLOWKIT_PG_PORT}/postgres"
export FLOWKIT_SCHEMA
export FLOWKIT_SERVICE_SOCKET="$FLOWKIT_RUNTIME_DIR/flowkit.sock"
export FLOWKIT_ACTIVITY_SOCKET="$FLOWKIT_RUNTIME_DIR/activity.sock"
export FLOWKIT_ACTIVITY_TOKEN="$(cat "$TOKEN_FILE")"

# ---------- web / engine dependency readiness --------------------------------

export PATH="$HOME/.local/bin:$PATH"
cd "$REPO_ROOT"
if [[ ! -d web/node_modules ]]; then
  mise exec -- pnpm --dir web install --frozen-lockfile
fi
if [[ ! -d dsh/rc3/node_modules ]]; then
  mise exec -- pnpm --dir dsh/rc3 install --frozen-lockfile
fi
if [[ "$REBUILD" == "1" || ! -f web/dist/index.html ]]; then
  (cd "$REPO_ROOT/web" && mise exec -- node node_modules/vite/bin/vite.js build)
fi

AUTH_FILE="${DEEPKODE_AUTH_FILE:-$REPO_ROOT/dsh/rc3/.state/.deepkode-auth.json}"
export DEEPKODE_AUTH_FILE="$AUTH_FILE"
if [[ ! -f "$AUTH_FILE" ]]; then
  echo "[deepkode] no owner credential at $AUTH_FILE; running auth-setup"
  mise exec -- node dsh/auth-setup.mjs
fi

# ---------- mode configuration ------------------------------------------------

TAILSCALE_URL=""
if [[ "$MODE" == "tailnet" ]]; then
  command -v tailscale >/dev/null 2>&1 || {
    echo "tailscale CLI not found; use --local or install Tailscale" >&2; exit 1;
  }
  if [[ -z "${FLOWKIT_TAILSCALE_HOST:-}" ]]; then
    FLOWKIT_TAILSCALE_HOST="$(tailscale status --json 2>/dev/null | mise exec -- node -e '
      let s = "";
      process.stdin.on("data", d => s += d).on("end", () => {
        try { process.stdout.write((JSON.parse(s).Self?.DNSName || "").replace(/\.$/, "")); } catch { process.stdout.write(""); }
      });')"
  fi
  [[ -n "$FLOWKIT_TAILSCALE_HOST" ]] || { echo "Could not determine Tailscale hostname" >&2; exit 1; }
  export DEEPKODE_LOCAL_MODE=0
  export DEEPKODE_TRUSTED_HOSTS="$FLOWKIT_TAILSCALE_HOST"
  TARGET="http://127.0.0.1:${DEEPKODE_PORT}"

  if ! tailscale serve status --json 2>/dev/null | mise exec -- node -e '
      let s = "";
      process.stdin.on("data", d => s += d).on("end", () => {
        try {
          const j = JSON.parse(s);
          const web = j.Web?.[process.argv[1] + ":" + process.argv[2]];
          process.exit(web?.Handlers?.["/"]?.Proxy === process.argv[3] ? 0 : 1);
        } catch { process.exit(1); }
      });' "$FLOWKIT_TAILSCALE_HOST" "$FLOWKIT_TAILSCALE_HTTPS_PORT" "$TARGET"; then
    echo "[flowkit] configuring Tailscale Serve https://${FLOWKIT_TAILSCALE_HOST}:${FLOWKIT_TAILSCALE_HTTPS_PORT} -> ${TARGET}"
    tailscale serve --bg --yes --https="$FLOWKIT_TAILSCALE_HTTPS_PORT" "$TARGET" >/dev/null || {
      echo "Could not configure Tailscale Serve. Run: tailscale serve --bg --yes --https=${FLOWKIT_TAILSCALE_HTTPS_PORT} ${TARGET}" >&2
      exit 1
    }
  fi
  TAILSCALE_URL="https://${FLOWKIT_TAILSCALE_HOST}:${FLOWKIT_TAILSCALE_HTTPS_PORT}/"
else
  export DEEPKODE_LOCAL_MODE=1
  export DEEPKODE_FS_ROOTS="${DEEPKODE_FS_ROOTS:-$HOME/deepkode-workspaces}"
  mkdir -p "$DEEPKODE_FS_ROOTS"
  TAILSCALE_URL=""
fi

# ---------- start FlowKit Elixir sidecar -------------------------------------

SIDECAR_PID=""
SIDECAR_LOG="$FLOWKIT_RUNTIME_DIR/flowkit-sidecar.log"
SIDECAR_PID_FILE="$FLOWKIT_RUNTIME_DIR/flowkit-sidecar.pid"

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "$SIDECAR_PID" ]]; then
    if kill -0 -- "-$SIDECAR_PID" 2>/dev/null || kill -0 "$SIDECAR_PID" 2>/dev/null; then
      kill -TERM -- "-$SIDECAR_PID" 2>/dev/null || kill -TERM "$SIDECAR_PID" 2>/dev/null || true
      for _ in $(seq 1 25); do
        kill -0 -- "-$SIDECAR_PID" 2>/dev/null || kill -0 "$SIDECAR_PID" 2>/dev/null || break
        sleep 0.2
      done
      kill -KILL -- "-$SIDECAR_PID" 2>/dev/null || kill -KILL "$SIDECAR_PID" 2>/dev/null || true
    fi
  fi
  rm -f "$SIDECAR_PID_FILE"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ -f "$SIDECAR_PID_FILE" ]] && kill -0 "$(cat "$SIDECAR_PID_FILE" 2>/dev/null || true)" 2>/dev/null; then
  echo "FlowKit sidecar already running (pid $(cat "$SIDECAR_PID_FILE")); stop it first." >&2
  exit 1
fi
# stale Unix sockets are safe to remove only when no sidecar is alive
rm -f "$FLOWKIT_SERVICE_SOCKET" "$FLOWKIT_ACTIVITY_SOCKET"

echo "[flowkit] starting Elixir sidecar (log: $SIDECAR_LOG)"
: > "$SIDECAR_LOG"
setsid bash -c '
  set -e
  cd "$1/apps/flowkit_exec"
  export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
  exec mix run scripts/deepkode_service.exs
' _ "$FLOWKIT_ELIXIR_DIR" >"$SIDECAR_LOG" 2>&1 &
SIDECAR_PID=$!
echo "$SIDECAR_PID" > "$SIDECAR_PID_FILE"

for _ in $(seq 1 120); do
  if [[ -S "$FLOWKIT_SERVICE_SOCKET" ]]; then break; fi
  if ! kill -0 "$SIDECAR_PID" 2>/dev/null; then
    echo "FlowKit sidecar exited before creating its socket. Log tail:" >&2
    tail -40 "$SIDECAR_LOG" >&2 || true
    exit 1
  fi
  sleep 0.5
done
if [[ ! -S "$FLOWKIT_SERVICE_SOCKET" ]]; then
  echo "Timed out waiting for FlowKit socket $FLOWKIT_SERVICE_SOCKET. Log tail:" >&2
  tail -40 "$SIDECAR_LOG" >&2 || true
  exit 1
fi
echo "[flowkit] sidecar ready: $FLOWKIT_SERVICE_SOCKET"

# ---------- launch Deepkode ---------------------------------------------------

export DEEPKODE_FLOWKIT_SOCKET="$FLOWKIT_SERVICE_SOCKET"
export DEEPKODE_FLOWKIT_ACTIVITY_SOCKET="$FLOWKIT_ACTIVITY_SOCKET"
export DEEPKODE_FLOWKIT_ACTIVITY_TOKEN="$FLOWKIT_ACTIVITY_TOKEN"

echo
echo "============================================================"
if [[ "$MODE" == "tailnet" ]]; then
  echo " Deepkode + FlowKit is starting on Tailscale:"
  echo "   $TAILSCALE_URL"
  echo " (DEEPKODE_LOCAL_MODE=0; local directory mode is loopback-only)"
else
  echo " Deepkode + FlowKit is starting in LOCAL MODE (loopback only):"
  echo "   http://127.0.0.1:${DEEPKODE_PORT}/"
fi
echo " FlowKit schema: $FLOWKIT_SCHEMA"
echo " Sidecar log:   $SIDECAR_LOG"
echo " Press Ctrl+C to stop Deepkode and the FlowKit sidecar."
echo " PostgreSQL remains running for the next start."
echo "============================================================"
echo

cd "$REPO_ROOT"
mise exec -- node dsh/launcher.mjs
