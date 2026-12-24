#!/usr/bin/env bash
# End-to-end FlowKit Elixir + Deepkode integration harness (plan Task 8).
#
# Wrapper for `dsh/rc3/integration-flowkit.mjs`, which itself starts and stops
# everything disposable: a --rm PostgreSQL 16 container (stopped via
# `su postgres -c 'pg_ctl ... -m fast stop'` so it removes itself), the real
# Elixir FlowKit executor sidecar (apps/flowkit_exec/scripts/deepkode_service.exs),
# and a real Deepkode engine against temp state with a mock loopback SSE provider.
#
# Env overrides:
#   FLOWKIT_ELIXIR_DIR  FlowKit worktree (default /home/appadmin/workspace/flowkit-elixir-plan)
#   FLOWKIT_IT_PG       postgres image (default postgres:16)
#
# Requires: docker, mise, a compiled apps/flowkit_exec (mix deps), and the
# Deepkode web build (pnpm --dir web exec vite build). No provider keys needed.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export FLOWKIT_ELIXIR_DIR="${FLOWKIT_ELIXIR_DIR:-/home/appadmin/workspace/flowkit-elixir-plan}"

cd "$repo_root"
exec mise exec -- node dsh/rc3/integration-flowkit.mjs "$@"
