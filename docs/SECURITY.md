# Security model

Deepkode can browse configured server paths and drive git on the host, so **business API routes require an authenticated session**.
The default RC3 runtime uses `dsh/rc3/deepkode-auth.js`; the legacy runtime uses `dsh/deepkode-auth.js`. The static sign-in page and public auth endpoints intentionally remain reachable without a session.

## Setup

```bash
DEEPKODE_AUTH_FILE="$PWD/dsh/rc3/.state/.deepkode-auth.json" \
  mise exec -- node dsh/auth-setup.mjs
mise exec -- node dsh/launcher.mjs
```

- Reset the password by running `auth-setup.mjs` again and restarting the engine (a restart also drops every session).
- `DEEPKODE_PASSWORD` can bootstrap a *missing* credential (min 12 chars); it is removed from the process environment so agent tasks never inherit it.
- Keep `.deepkode-auth.json` private; it is git-ignored. Back it up like any secret.

## What is enforced

| Control | Behaviour |
|---|---|
| Gate | All routes → 401 without a session, except `/api/auth/{login,status,logout}`. WebSocket and SSE `/api/events` included. |
| Session | 256-bit random token in an `HttpOnly; SameSite=Lax` cookie (`Secure` when served over HTTPS). Only its SHA-256 is stored, in memory. 12 h idle / 7 d absolute. Logout (Shift-click Sign out = everywhere) and expiry close that session's live streams. |
| CSRF / rebinding | State-changing requests and WebSocket upgrades must be same-origin (`Origin` host == `Host`) or listed in `DEEPKODE_ALLOWED_ORIGINS`; `Sec-Fetch-Site: cross-site` is refused. |
| Brute force | After 5 failures per client address (25 globally): exponential backoff, `429` + `Retry-After`. `X-Forwarded-For` is trusted only from a loopback peer (the Vite proxy). |
| Filesystem | Directory browsing, project registration and `/api/tasks` `cwd` are confined: browse/register to `DEEPKODE_FS_ROOTS` (default: home directory; symlinks resolved), tasks to registered projects. |
| Headers | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on `/api`, CSP on the SPA. |

## Local directory mode (opt-in)

`DEEPKODE_LOCAL_MODE=1` enables the owner-workstation editing path. It is **off by default**, requires an explicit non-empty `DEEPKODE_FS_ROOTS`, and is intended only for the direct loopback gateway. Never enable it on a Tailscale or other proxied service; the loopback check rejects forwarding headers and non-local Host/Origin, but cannot distinguish an arbitrary local relay from a direct client.

- **Admission:** signed-in owner session plus direct-loopback peer, exact loopback Host with the actual service port, same-origin checks, and no `Forwarded`/`X-Forwarded-*`/`X-Real-IP` headers on HTTP or WebSocket upgrades. `GET /api/local-mode` is authenticated and returns only `{enabled}`. Config is validated before the gateway mounts; only `1`, `0` or unset are valid for `DEEPKODE_LOCAL_MODE`.
- **Workspace boundary:** projects must be existing directories inside a configured canonical root, and registration rejects symlink aliases, overlapping/enclosing roots, protected paths, and existing projects. Deepkode's source checkout, runtime directory, state, auth file, SQLite DB, session logs, provider config and model config are protected, including canonical identities and ancestors. A registered folder that later moves is rejected on the next operation. The Linux file adapter is descriptor-relative, uses `O_NOFOLLOW`/`O_DIRECTORY` traversal, checks file identity, rejects links/hardlinks/nonregular/oversized/invalid UTF-8 input, and caps text files at 1 MiB. It opens a workspace handle and rejects after close.
- **Tools and leases:** only eligible card executions receive `read_workspace_text` and `write_workspace_text` with workspace-relative paths. Inherited tool surfaces are denied before registration and the effective registry is checked; there is no shell, delete, process, subagent, patch interpreter, automatic worktree, acceptance command, auto-merge or auto-run. Ordinary chats receive no file tools. At most one writer per canonical workspace (including follow-ups) holds a lease until the agent is idle and writes have drained; competing card/execution/follow-up requests return `409 LOCAL_WORKSPACE_BUSY` without leaving an empty second card. `confirm_local: true` is required for card create, new execution and follow-up comments that can write; missing confirmation returns `409 LOCAL_CONFIRMATION_REQUIRED`. The raw `cwd` in a task request is never authority for a local write: it must resolve to the registered project folder.
- **Evidence:** successful tool writes only are recorded in `local_evidence` (SQLite, keyed by session) and restored into task detail on restart. Bounds are 100 unique workspace-relative paths, 16 KiB per text diff and 64 KiB total, with a truncation flag. Diffs are computed from before/after text values; `.git` is only a marker for choosing diff presentation — no Git command is run. Non-Git folders show changed paths only.
- **Memory:** automatic and manual model distillation are disabled unless both `DEEPKODE_LOCAL_DISTILL_PROVIDER` and `DEEPKODE_LOCAL_DISTILL_MODEL` are set. The explicit route is resolved separately from the task route, checked against the model catalog, and mounted with a verified tool-free scope and a temporary cwd; unavailable routes are skipped with no fallback to DeepSeek or the task model. Rule-based capture remains available. Project notes and JSONL history stay in the existing stores outside workspaces.
- **Explicitly unavailable in local mode:** `GET /api/projects/:pid/files`, `GET /api/projects/:pid/files/read`, `GET /api/projects/:pid/repo-status`, `POST /api/projects/:pid/checkout`, `POST /api/cards/:id/calibrate`, `POST /api/cards/:id/executions`, `POST /api/chats/:sid/fork`, `POST /api/experiments/run` and `POST /api/fs/pick` return `409 LOCAL_OPERATION_UNAVAILABLE` (fork in a card/chat may be rejected by the task service). The worktree, acceptance and approval plugins are not mounted at all. Existing `POST /api/projects/:pid/cards` with confirmation creates and starts a local card; without confirmation it returns `409`.

**Limits:** this is not an OS sandbox or a dedicated OS identity. The agent and gateway run as the engine OS user; structured file tools are confined, but the owner must treat the machine and chosen repositories as trusted. Disabling local mode does not undo edits already applied to the original directory. No local inference is claimed: model prompts still leave the machine to the configured provider. Linux is the tested platform in this release; macOS needs separate evidence before being claimed. Rollback is unsetting `DEEPKODE_LOCAL_MODE` (or setting `0`) and restarting the engine; stored history, notes and evidence remain.

## Network posture

- The engine binds `127.0.0.1:3081`; the Vite dev server now binds `127.0.0.1:5173` (was `0.0.0.0`). Opt in to remote access with `DEEPKODE_WEB_HOST=0.0.0.0`.
- **Authentication does not encrypt.** For any non-local access put TLS in front (e.g. `tailscale serve`, Caddy, nginx) and have it preserve the `Host` header
  (or list the public origin in `DEEPKODE_ALLOWED_ORIGINS`) and set `X-Forwarded-Proto: https` so cookies get `Secure`.
- Production: `pnpm build` in `web/`; the engine then serves `web/dist` itself on the same origin as `/api` (`deepkode-static.js`; override with `DEEPKODE_WEB_DIST`).

## FlowKit executor sidecar (opt-in)

The FlowKit workflow integration adds two **Unix domain sockets and one shared token** between the engine and the co-located Elixir executor. It is off unless `DEEPKODE_FLOWKIT_SOCKET` is set, and it adds no TCP listener and no distributed Erlang node.

- **Transport:** the gRPC executor socket and the Deepkode activity-callback socket live under an owner-only (`0700`) directory; the callback bridge chmods its socket `0600` and never logs the token. The executor never sees provider credentials or API keys: model traffic stays inside Deepkode, and activity requests/responses carry bounded JSON only (≤ 1 MiB per line). Provider failures surface as retryable activity errors; invalid model output is permanent.
- **Token:** `DEEPKODE_FLOWKIT_ACTIVITY_TOKEN` is compared in constant time (SHA-256 digests) on every activity request; requests with a wrong token, version or handler are rejected without invoking the handler. Generate it per deployment (`openssl rand -hex 32`).
- **Local mode interplay:** workflow starts require the same `confirm_local: true` (otherwise `409 LOCAL_CONFIRMATION_REQUIRED`) and the same workspace/lease admission as ordinary cards; branch tasks run through the same two text-file tools with **one writer per workspace** (executor concurrency is pinned to 1 in local mode). Cancellation aborts the mapped live DSH session and releases the workspace lease.
- **Durable state:** the executor keeps all workflow state in its PostgreSQL schema (`FLOWKIT_POSTGRES_URL`/`FLOWKIT_SCHEMA`); Deepkode's SQLite holds only the card↔run linkage and per-operation session/evidence mappings (bounded JSON). No run state, tokens or prompts are written to the sockets beyond one request/response pair.
- **Fixtures:** `bash scripts/run-flowkit-deepkode-integration.sh` proves the whole surface against a disposable `--rm` PostgreSQL 16 container, temp state, a mock loopback SSE provider and temp sockets, and removes every container/process/socket/directory in `finally`. Never point it at real project folders, real provider keys or a production database.

## Known limits

- Single owner, no roles, no 2FA. Sessions are in memory (restart = sign in again).
- An authenticated user can still make the agent run commands as the engine's OS user; run the engine as a dedicated low-privilege user or in a container/sandbox if that matters.
- `DEEPKODE_PORT` / `DEEPKODE_ENGINE_URL` exist for tests and non-default deployments.

## Tests

`cd dsh && node --test test/auth.test.mjs` boots the real engine on throwaway ports and checks: fail-closed start, 401 on every registered route (derived from the source), WebSocket/SSE refusal, cookie flags, tampered cookies, CSRF, filesystem confinement, logout/expiry stream closing, and throttling.

Local mode: `mise exec -- node --test dsh/test/local-workspace-policy.test.mjs`, `mise exec -- node dsh/rc3/integration-local.mjs --phase all`, and the disposable browser fixture via `DEEPKODE_LOCAL_BROWSER_FIXTURE=<private-temp-path> mise exec -- node dsh/rc3/integration-local.mjs`. The harness creates only temp owner auth/state, synthetic provider SSE and disposable workspaces, and removes them on exit; do not point it at real project folders or keys.
