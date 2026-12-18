# Deepkode rename

Status: implemented in source; no service cutover or live-data changes.

## Starting point

The checkout is clean on `working-copy` (`dc1b76f`), with the RC3 integration. Local `main` (`8cb0142`) is its ancestor and still lacks the RC3 commit. Do the rename against the RC3 source; do not switch to the older branch or rewrite Git history. Landing the verified result on `main` can be a fast-forward after the migration and verification gates are accepted. Do not push or cut over the running service as part of this source refactor.

Existing Helmsman branding occurs in engine filenames, Cordis plugin identities, internal services, public environment variables, state paths, cookie and browser preferences, assets, benchmarks and docs. A string-only replacement would compile some paths while silently breaking data and deployment discovery. The installed DSH packages, FlowKit/Temporal identifiers, external historical refs and repository history are not the product rename target.

## Phases

1. **Contracts and data map.** Choose `Deepkode` in prose, `deepkode` in filesystem/package/plugin IDs, `deepkode*` for camel case and `DEEPKODE_*` for config. Keep REST paths, opaque IDs, SQL schemas, session serialization and provider credential refs stable. Name full old/new config and path pairs. Move to a new cookie name (requires one sign-in) and Deepkode UI preference keys. Existing browser preferences may reset; server-side data must not. Publish an explicit operator mapping before removing old config lookups. Preserve ignored coverage for old state so it cannot be committed accidentally.
2. **Atomic engine rename.** Rename engine/plugin files under `dsh/` and `dsh/rc3/`, update imports, RC3 runtime staging, legacy Cordis rows, preset plugins, loader/service IDs, packages, tests and tooling together. Keep RC3 the default. New deployments use Deepkode paths; an existing deployment keeps its data by setting the renamed overrides to the same absolute files/directories. Do not automatically move SQLite/WAL, JSONL, owner hashes, DSH credentials, or Git worktrees. For existing worktree references, use format/ownership-aware detection or test a read-only compatibility adapter rather than renaming directories in place. If that detection needs an old physical name, isolate it as a migration compatibility exception, not branding.
3. **UI, docs and cleanup.** Rename branding, icon and styles, browser keys, benchmarks and examples. Keep only the old names required for a clear upgrade guide, archived links that still resolve, and old-state ignore rules. Any additional executable reference is a deliberate compatibility decision, not an accidental leftover. Remove stale named generated assets by building into a clean output directory. Never delete existing server data.
4. **Verification and landing.** From the RC3 development shell, run `node --test dsh/test/auth.test.mjs` and `node dsh/rc3/integration-rc3.mjs`. Run the legacy-format Session Log suite with the repository direnv toolchain; build the Vite UI from a frozen install; test sign-in, project/default model settings, and a first chat request in a browser against a disposable store. Add an upgrade fixture that reopens a copied existing state via the renamed settings and preserves projects, diagnostics, provider credential lookup, and worktree inference. Test both launch paths and scan tracked paths/content case-insensitively; list every permitted historical or migration exception. Check `git diff --check` and only then promote to `main` without discarding the RC3 baseline.

## Files and rollback

| Scope | Action | Depends on |
|---|---|---|
| `dsh/helmsman-*.js`, `dsh/rc3/helmsman-*`, `dsh/launcher.mjs`, `dsh/*.cordis.yml`, `dsh/agent-presets/`, `dsh/model-select.js` | Rename modules and update service wiring as one executable change | Naming and data contracts |
| `dsh/test/`, `dsh/rc3/integration-rc3.mjs`, `dsh/*package.json`, `dsh/rc3/package.json`, related locks and benchmark tooling | Update callers and assert both launch paths, state and authorization | Engine rename |
| `web/public/`, `web/src/`, `web/index.html`, `web/vite.config.ts`, `web/package.json` | Rename assets, text, preferences and runtime config | Config contracts |
| `.gitignore`, `AGENTS.md`, `README.md`, `docs/`, `benchmarks/` | Document new setup, preserve old-state ignores and add upgrade mapping | Data and release decisions |

Keep the original RC3 commit and running preview untouched until the verification gate. Revert the source rename if needed; because the plan does not move or mutate existing data during cutover, rollback uses the original code and launch settings against unchanged paths. Any later deployment needs its own backup, isolated state rehearsal and rollback check.

## Upgrading an existing RC3 deployment

Stop the old engine before the new one opens any of its state. Take a consistent backup of the SQLite database (including WAL state), sessions, owner hash, and DSH home. Replace the `HELMSMAN_` prefix with `DEEPKODE_` in the operator's launch environment while **keeping the values unchanged**. This applies to `AUTH_FILE`, `DB`, `SESSIONS_ROOT`, `FS_ROOTS`, `PROVIDER_CONFIG`, `WEB_DIST`, `PORT`, `ALLOWED_ORIGINS`, `TRUSTED_HOSTS`, `SESSION_IDLE_MS`, `SESSION_MAX_MS`, and `PASSWORD` (bootstrap only). The same prefix change applies to `CORDIS`, `DSH_ROOT`, `ENGINE_URL`, `WEB_HOST`, `MODEL_FILE`, `WORKSPACE`, and `COMPRESSION` wherever used by a frontend, legacy composition, or benchmark. Keep `DSH_HOME` and provider key refs (`DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) unchanged. Check layered configuration filenames and overrides as well as environment variables.

| State | New default | How to retain an existing deployment's data |
|---|---|---|
| RC3 SQLite | `dsh/rc3/.state/deepkode.sqlite` | Set `DEEPKODE_DB` to the previous absolute DB path, even if it ends in `helmsman.sqlite`. |
| RC3 owner hash | `dsh/rc3/.state/.deepkode-auth.json` | Set `DEEPKODE_AUTH_FILE` to the previous absolute hash path. Do not copy the password into launch settings. |
| RC3 JSONL and credentials | `dsh/rc3/.state/sessions` and `dsh/rc3/.state/dsh-home` | Set `DEEPKODE_SESSIONS_ROOT` and `DSH_HOME` to the previous absolute directories. This is not a legacy DSH format conversion. |
| Legacy DB, hash and model file | `.deepkode.db`, `.deepkode-auth.json`, `.deepkode/model-selection.json` | The explicit legacy launcher can use existing paths through `DEEPKODE_DB`, `DEEPKODE_AUTH_FILE`, and `DEEPKODE_MODEL_FILE`. |
| Worktrees | `.deepkode/worktrees/` | Leave existing `.helmsman/worktrees/` in place; replay recognizes both. |

Sign in again after cutover: the cookie changed to `deepkode_session` and cookies are process-local. Theme and other browser preferences may reset. Before switching traffic, verify project list, Session Log and model settings against the restored state; point the old launcher and env back at the unchanged paths if rolling back. The migration test seeds a disposable store with the pre-rename RC3 engine and reopens it with the renamed engine; it does not read or modify deployment data.
