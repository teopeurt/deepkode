# Security model

Deepkode can browse configured server paths and drive git on the host, so **business API routes require an authenticated session**.
The default RC3 runtime uses `dsh/rc3/deepkode-auth.js`; the legacy runtime uses `dsh/deepkode-auth.js`. The static sign-in page and public auth endpoints intentionally remain reachable without a session.

## Setup

```bash
DEEPKODE_AUTH_FILE="$PWD/dsh/rc3/.state/.deepkode-auth.json" \
  nix develop path:./dsh/rc3 --command node dsh/auth-setup.mjs
nix develop path:./dsh/rc3 --command node dsh/launcher.mjs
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

## Network posture

- The engine binds `127.0.0.1:3081`; the Vite dev server now binds `127.0.0.1:5173` (was `0.0.0.0`). Opt in to remote access with `DEEPKODE_WEB_HOST=0.0.0.0`.
- **Authentication does not encrypt.** For any non-local access put TLS in front (e.g. `tailscale serve`, Caddy, nginx) and have it preserve the `Host` header
  (or list the public origin in `DEEPKODE_ALLOWED_ORIGINS`) and set `X-Forwarded-Proto: https` so cookies get `Secure`.
- Production: `pnpm build` in `web/`; the engine then serves `web/dist` itself on the same origin as `/api` (`deepkode-static.js`; override with `DEEPKODE_WEB_DIST`).

## Known limits

- Single owner, no roles, no 2FA. Sessions are in memory (restart = sign in again).
- An authenticated user can still make the agent run commands as the engine's OS user; run the engine as a dedicated low-privilege user or in a container/sandbox if that matters.
- `DEEPKODE_PORT` / `DEEPKODE_ENGINE_URL` exist for tests and non-default deployments.

## Tests

`cd dsh && node --test test/auth.test.mjs` boots the real engine on throwaway ports and checks: fail-closed start, 401 on every registered route (derived from the source), WebSocket/SSE refusal, cookie flags, tampered cookies, CSRF, filesystem confinement, logout/expiry stream closing, and throttling.
