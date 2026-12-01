# Security model

Helmsman's engine can run an agent with a shell, read files and drive git on the host, so **every route requires an authenticated session**.
The underlying dsh web server has no authentication of its own; `dsh/helmsman-auth.js` adds it in one place by wrapping the server's route,
WebSocket-upgrade and fallback lookup, so routes registered by any plugin are gated automatically.

## Setup

```bash
cd dsh
node auth-setup.mjs            # prompts (no echo) and writes ./.helmsman-auth.json (mode 600, scrypt hash only)
node launcher.mjs cordis.yml   # refuses to start if no credential exists
```

- Reset the password by running `auth-setup.mjs` again and restarting the engine (a restart also drops every session).
- `HELMSMAN_PASSWORD` can bootstrap a *missing* credential (min 12 chars); it is removed from the process environment so agent tasks never inherit it.
- Keep `.helmsman-auth.json` private; it is git-ignored. Back it up like any secret.

## What is enforced

| Control | Behaviour |
|---|---|
| Gate | All routes → 401 without a session, except `/api/auth/{login,status,logout}`. WebSocket and SSE `/api/events` included. |
| Session | 256-bit random token in an `HttpOnly; SameSite=Lax` cookie (`Secure` when served over HTTPS). Only its SHA-256 is stored, in memory. 12 h idle / 7 d absolute. Logout (Shift-click Sign out = everywhere) and expiry close that session's live streams. |
| CSRF / rebinding | State-changing requests and WebSocket upgrades must be same-origin (`Origin` host == `Host`) or listed in `HELMSMAN_ALLOWED_ORIGINS`; `Sec-Fetch-Site: cross-site` is refused. |
| Brute force | After 5 failures per client address (25 globally): exponential backoff, `429` + `Retry-After`. `X-Forwarded-For` is trusted only from a loopback peer (the Vite proxy). |
| Filesystem | Directory browsing, project registration and `/api/tasks` `cwd` are confined: browse/register to `HELMSMAN_FS_ROOTS` (default: home directory; symlinks resolved), tasks to registered projects. |
| Headers | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on `/api`, CSP on the SPA. |

## Network posture

- The engine binds `127.0.0.1:3081`; the Vite dev server now binds `127.0.0.1:5173` (was `0.0.0.0`). Opt in to remote access with `HELMSMAN_WEB_HOST=0.0.0.0`.
- **Authentication does not encrypt.** For any non-local access put TLS in front (e.g. `tailscale serve`, Caddy, nginx) and have it preserve the `Host` header
  (or list the public origin in `HELMSMAN_ALLOWED_ORIGINS`) and set `X-Forwarded-Proto: https` so cookies get `Secure`.
- Production: `pnpm build` in `web/`; the engine then serves `web/dist` itself on the same origin as `/api` (`helmsman-static.js`; override with `HELMSMAN_WEB_DIST`).

## Known limits

- Single owner, no roles, no 2FA. Sessions are in memory (restart = sign in again).
- An authenticated user can still make the agent run commands as the engine's OS user; run the engine as a dedicated low-privilege user or in a container/sandbox if that matters.
- `HELMSMAN_PORT` / `HELMSMAN_ENGINE_URL` exist for tests and non-default deployments.

## Tests

`cd dsh && node --test test/auth.test.mjs` boots the real engine on throwaway ports and checks: fail-closed start, 401 on every registered route (derived from the source), WebSocket/SSE refusal, cookie flags, tampered cookies, CSRF, filesystem confinement, logout/expiry stream closing, and throttling.
