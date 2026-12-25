# deepkode

> An autonomous coding setup built as a durable workflow: **FlowKit/Temporal** as the control plane and
> **[DeepCode](https://github.com/HKUDS/DeepCode)** as the execution plane.
> Pipeline: Input → Triage → Project → Task → Memory. Every task gets a plan and an adversarial check before execution, and success is judged from evidence.

The design lives in [`docs/specs/001-deepcode-flowkit-execution-plane.md`](docs/specs/001-deepcode-flowkit-execution-plane.md) (Spec C, v0.3),
with S0 results in [`001a-s0-findings.md`](docs/specs/001a-s0-findings.md), the S1 runbook in [`001b-s1-runbook.md`](docs/specs/001b-s1-runbook.md),
and the remaining work in [`002-remaining-work-plan.md`](docs/specs/002-remaining-work-plan.md).
Nothing of the new path is built beyond the S0 probes and the `worker/` skeleton.

## Spec C status

| Phase | State | Where |
|---|---|---|
| S0: DeepCode viability (mock model) | Done, verdict GO | `docs/specs/001a-s0-findings.md`, `spikes/s0/` |
| S1: one `runSubagent` with a real model and key | **Prepared, not run. Run it in your own environment** | Spec C §10, S1 row |
| S2 to S6 | Not started | Spec C §10 |

### Running S1 elsewhere

S1 needs things this sandbox lacked: a real model API key (set it yourself, never commit it), a Temporal dev server, `git`, and ideally bubblewrap for the OS sandbox.
The step-by-step runbook and findings template are in [`docs/specs/001b-s1-runbook.md`](docs/specs/001b-s1-runbook.md). The worker skeleton is in `worker/` (`cd worker && bun test`; the real `DeepCodePlane` has never run and has guessed RPC names marked S1-CONFIRM). S0 already shows how to drive DeepCode: see `spikes/s0/README.md` (same RPC probes, with a real provider in place of the mock).
Exit criteria are in Spec C §10: zero duplicate threads or turns after killing the worker mid-turn, bounded cancellation, denied writes classed as failed, a failing Goal check not accepted, and a Goal paused by a service restart resumed by the retried activity.
DeepCode's service claims port 3081, the same port as the legacy engine, so do not run both.
FlowKit changes this depends on are on `teopeurt/flowkit`, branch `feat/auto-gated-ai-steps` (specs in its `docs/superpowers/specs/`).

---

# Legacy engine (being retired)

The repository still contains the earlier task-based workspace: a local-first coding-agent workspace running as plugins inside the
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) engine, with a React frontend. Spec C §11 plans its retirement. The sections below describe that code as it stands.

### Highlights

- **Tasks are sessions**: creating a card runs it automatically, managed on a board; one card can have multiple executions (fork a new generation)
- **Comments are control**: no interrupting pop-ups; every instruction/decision goes through the comment stream + the approval queue (a first-class surface)
- **Waiting state machine**: plan awaiting approval / permission request / acceptance gate / cost budget —— when a task is stuck it says clearly "why, and what it needs"
- **Preset profiles**: the axes (collaboration mode × execution setting × approval posture × sandbox) collapse into named presets,
  and you pick one when creating a card; plan mode produces a plan for you to approve automatically, and the delivery setting enforces an acceptance gate
- **Project knowledge base**: tasks are captured automatically on completion (with a specificity bar, so generic summaries stay out), bitemporal + trust levels
- **Context assembly**: new tasks automatically carry earlier conclusions (prefix partitioning → KV-cache hits, lower cost)
- **Controlled experiments**: run the same task set twice, "with assembly vs bare", and use acceptance pass rate / cost data to answer "does assembly actually help"

### Quick start

### Prerequisites

- [mise](https://mise.jdx.dev/) (see `AGENTS.md`). `mise.toml` pins Node and pnpm.
- An API key for at least one of DeepSeek, OpenAI or Anthropic to run model requests. The app can start without a provider key.

### Start

The default launcher runs [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `0.3.0-rc.3` and serves the UI, API and live events from one loopback address. Run these commands from the repository root:

```bash
mise trust ./mise.toml
mise install
mise exec -- pnpm --dir web install --frozen-lockfile
mise exec -- pnpm --dir web exec vite build
mise exec -- pnpm --dir dsh/rc3 install --frozen-lockfile
DEEPKODE_AUTH_FILE="$PWD/dsh/rc3/.state/.deepkode-auth.json" \
  mise exec -- node dsh/auth-setup.mjs
mise exec -- node dsh/launcher.mjs
```

Open http://127.0.0.1:3081, sign in, and add a provider key in **Settings → Model**. Choose a project default model there or override it in **New chat** before sending a message. The RC3 default writes to separate state; it does not migrate legacy history or mount legacy shell/file tools and agent presets. For fallback and state details, see [the engine guide](dsh/README.md) and [security setup](docs/SECURITY.md).

### Local directory mode (opt-in)

Local directory mode lets one owner edit ordinary folders they control from a card task on the same machine. It is a **path boundary, not an OS sandbox**: edits affect the original directory, the runner stays the engine's OS user, and disabling the mode does not undo edits.

- **Keep it off the Tailscale service.** Enable it only on the direct loopback gateway; never put a proxy in front of it.
- **Server configuration only** (no browser toggle). From the repository root:

```bash
mise trust ./mise.toml
mise install
mise exec -- pnpm --dir web install --frozen-lockfile
mise exec -- pnpm --dir web exec vite build
mise exec -- pnpm --dir dsh/rc3 install --frozen-lockfile
DEEPKODE_AUTH_FILE="$PWD/dsh/rc3/.state/.deepkode-auth.json" \
  mise exec -- node dsh/auth-setup.mjs

export DEEPKODE_LOCAL_MODE=1
export DEEPKODE_FS_ROOTS="$HOME/deepkode-workspaces"   # explicit non-empty list; use the platform path delimiter
mise exec -- node dsh/launcher.mjs
```

`DEEPKODE_LOCAL_MODE` accepts only `1` or `0`/unset. In local mode `DEEPKODE_FS_ROOTS` is required and must not overlap Deepkode's source, runtime, state, credentials or model config. Sign in with the owner credential you just set at `http://127.0.0.1:3081`; add an existing folder inside a configured root through **New project**. Root paths are resolved canonically; symlinks and enclosing/protected roots are rejected. A registered folder that later moves is refused.

**What a card can do:** only a card execution gets two text file tools, `read_workspace_text` and `write_workspace_text`, relative to the registered folder. There is no shell, delete, patch interpreter, subagent, automatic worktree, acceptance gate or auto-merge. Ordinary chats remain chat-only. One write-capable run per folder is allowed, including confirmed follow-ups. Before **New card**, **Run**, or a follow-up write, the UI shows **Local · no sandbox**, the exact resolved folder and an explicit confirmation. File changes appear in task detail: a text diff in Git-marker folders and changed paths in plain folders. These edits are already on disk; **run project tests yourself in a terminal**.

**Project memory:** leaving `DEEPKODE_LOCAL_DISTILL_PROVIDER` and `DEEPKODE_LOCAL_DISTILL_MODEL` unset disables model distillation and keeps rule-based note capture with zero distillation model requests. Set both together to opt into a separate memory route; it is checked against the model catalog, mounted without tools, and skipped (never falling back to the task model or DeepSeek) when unavailable. Notes remain project-scoped.

**Model requests still go to your configured provider.** Local mode does not mean local inference, and it does not remove the need for a provider key set in **Settings → Model**.

**Rollback:** stop the engine, unset `DEEPKODE_LOCAL_MODE` (or set it to `0`) and start it again. Worktrees/acceptance/approval compose in normal mode; history, notes and local evidence persist in the configured state stores. Rollback does not reverse files already edited. This first release is verified on Linux only; macOS requires its own smoke test before being claimed.

### FlowKit workflow cards (opt-in Elixir executor)

Workflow cards run a pinned FlowKit definition (`triage → assess → plan → branch tasks → synthesize`) on a co-located **Elixir/OTP FlowKit executor** sidecar. The integration is **off unless `DEEPKODE_FLOWKIT_SOCKET` is set**; without it workflow routes return `503 FLOWKIT_UNAVAILABLE` and every other feature is unchanged.

- **What you need:** PostgreSQL 16 (the executor's only durable store), Elixir 1.18/OTP 27 with `apps/flowkit_exec` deps compiled (`flowkit:` repo), and the same owner setup as local mode. No new npm or Hex dependencies.
- **Shared configuration (both processes):**

```bash
export FLOWKIT_SERVICE_SOCKET=/tmp/flowkit-it/flowkit.sock     # gRPC Unix socket (owner-only dir)
export FLOWKIT_ACTIVITY_SOCKET=/tmp/flowkit-it/activity.sock   # Deepkode activity callback socket
export FLOWKIT_ACTIVITY_TOKEN="$(openssl rand -hex 32)"        # shared callback token, never logged
export FLOWKIT_POSTGRES_URL=postgresql://postgres@127.0.0.1:5432/postgres
export FLOWKIT_SCHEMA=flowkit_deepkode                          # optional, default as shown

# Deepkode side
export DEEPKODE_FLOWKIT_SOCKET="$FLOWKIT_SERVICE_SOCKET"
export DEEPKODE_FLOWKIT_ACTIVITY_SOCKET="$FLOWKIT_ACTIVITY_SOCKET"
export DEEPKODE_FLOWKIT_ACTIVITY_TOKEN="$FLOWKIT_ACTIVITY_TOKEN"
# optional: DEEPKODE_FLOWKIT_NAMESPACE (deepkode), _WORKER (deepkode-node), _HANDLER_REGISTRY_VERSION (deepkode-v1)
```

- **Run the sidecar** from the FlowKit repo: `cd apps/flowkit_exec && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 mix run scripts/deepkode_service.exs` (same env; it connects the store, listens on the socket and removes the socket on shutdown).
- **Quick start everything:** `./scripts/run-flowkit-app.sh` starts the persistent PostgreSQL container (`deepkode-flowkit-pg`, `127.0.0.1:55432`), fetches and compiles the FlowKit Elixir executor (`mix deps.get && mix compile` in `apps/flowkit_exec`) and the optional FlowKit Inspector (`mix deps.get && MIX_ENV=prod mix compile` in `apps/flowkit_live`), starts the Elixir sidecar, installs the read-only Inspector views (`inspector_gate` over `FLOWKIT_SCHEMA`, from `scripts/flowkit-inspector-views.sql`, with a generated `inspector_reader` password), starts the standalone Inspector (`http://127.0.0.1:4040/`, token login printed in the banner, scoped to `FLOWKIT_INSPECTOR_NAMESPACE`, default `deepkode`) and Deepkode. Default (`--tailnet`) publishes Deepkode through Tailscale Serve HTTPS at `https://<tailnet-hostname>:8443/` and runs standard mode (`DEEPKODE_LOCAL_MODE=0`) because local mode is loopback-only. Use `./scripts/run-flowkit-app.sh --local` for local directory mode at `http://127.0.0.1:3081/`; `--rebuild` rebuilds `web/dist`. `FLOWKIT_ELIXIR_DIR` defaults to `$HOME/workspace/flowkit-main` when that checkout exists (fallback: `flowkit-elixir-plan`); the Inspector requires a FlowKit checkout that includes `apps/flowkit_live` and can be skipped with `FLOWKIT_INSPECTOR_ENABLED=0`. Press Ctrl+C to stop Deepkode, the sidecar and the Inspector (PostgreSQL stays for the next run).
- **Stop / restart cleanly:** `./scripts/run-flowkit-app.sh --stop` stops the running stack (launcher, Inspector, sidecar), clears stale sockets and pid files, and exits. Use it when a previous run was aborted (e.g. `FlowKit sidecar already running (pid …)`, or port 3081 still bound) — then start again normally. The script writes `launcher.pid`, `flowkit-sidecar.pid` and `inspector.pid` under `FLOWKIT_RUNTIME_DIR`; Ctrl+C (pressed once) stops all three the same way, and cleanup ignores further INT/TERM while it is shutting things down.
- **Run Deepkode** as above (`DEEPKODE_LOCAL_MODE=1` works too — workflow cards obey the local-mode confirmation, workspace and single-writer rules, and run branch tasks one at a time).
- **Use it:** in the UI, choose engine **FlowKit** on **New card** (or `POST /api/projects/:pid/workflows` with `confirm_local: true` in local mode). The API answers `202 {card_id, run_id}` immediately; card detail shows the workflow stage/status and task rows; `GET /api/workflows/:run_id` and `POST /api/workflows/:run_id/cancel` are the read/cancel surfaces.
- **Crash behavior:** PostgreSQL holds the run. Restarting Deepkode or the sidecar resumes drivers/runs from durable state; in-flight activities replay by operation key instead of duplicating sessions or file writes; cancel fences late work and aborts the mapped live DSH session.
- **End-to-end proof:** `scripts/run-flowkit-deepkode-integration.sh` (or `mise exec -- node dsh/rc3/integration-flowkit.mjs`) starts a disposable `--rm` PostgreSQL 16 container, the real sidecar and a real engine against temp state, exercises disabled/503, local-mode confirmation, a full run with one revise round, both restarts, cancel fencing and cleanup, and removes everything in `finally`.

### Tests

```bash
mise exec -- node dsh/rc3/integration-rc3.mjs
mise exec -- node dsh/rc3/integration-local.mjs --phase all
bash scripts/run-flowkit-deepkode-integration.sh   # disposable PG 16 + real Elixir FlowKit sidecar + real engine
```

### Tech stack

| Layer | Technology |
|---|---|
| Engine | [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh, engine-plugin form: HTTP gateway + orchestration + projection + approvals + knowledge base + worktrees all inside the engine process) |
| Engine plugins | JavaScript (ESM) · cordis composition · official dsh-host-webserver / dsh-agent-presets / dsh-user-approval |
| Frontend | React 18 · Vite · zustand |

### Layout

```
dsh/         dsh engine composition + business plugins (api/tasks/board/approval/kb/worktree/model-select)
  ├─ launcher.mjs          default engine entry point
  ├─ rc3/                 default DSH runtime, dependencies and integration test
  ├─ cordis.yml            legacy fallback composition
  ├─ <prefix>-*.js         business plugins (file names keep the original project prefix) (API / orchestration / projection / approvals / knowledge base / isolation / model switching)
  ├─ agent-presets/        task-level presets such as guard (tools/persona)
  └─ *.cordis.yml          standalone validation compositions for each plugin
web/         React frontend (talks to the engine on 3081 directly through the Vite proxy)
```
> The v1 standalone product service (server-ts) has been retired and deleted: its full history is kept on the `archive/v1-acp-client` branch + the `v1-acp-client` tag.

For a walkthrough of how the pieces fit together, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Roadmap (legacy engine)

- [x] P0: asset cards / approval queue / session drill-in / knowledge-base assembly / three-axis presets / controlled experiments
- [x] P1 · requirement calibration flow (the AI proposes acceptance criteria; approval writes them back to the card)
- [x] P1 · goal mode (goal mode + checkpoint confirmation per phase)
- [x] P1 · Yolo (fully hands-off approval axis, checkpoints skipped)
- [x] P1 · policy learning · decision capture (remember checkbox → policy atom → suggestion at count≥2 → one-click adoption)
- [x] P1 · sequential task curves (metrics page by execution order + A/B grouping for controlled experiments)
- [x] P1 · distillation agent (distill preset + separate ACP session, zero pollution of the main conversation; rule-based fallback)
- [x] P1 · policy learning · command-level allowlist (exact matching of rm/sudo/git push → decided in the approval queue; idempotent rejection via policy capture; skipped on the yolo axis)
- [x] P2 · vector retrieval (local bge-small-zh embeddings, hybrid retrieval: rule + semantic channels; D3-8 restored the semantic channel)
- [x] P2 · knowledge evolution (dedupe before capture + automatic merging in the library + poisoning detection)
- [x] P2 · file content preview (read endpoint + syntax highlighting + Markdown rendering)
- [x] P2 · hot-reloaded settings (retrieval threshold / brief entry count, persisted in storage, no restart needed)
- [x] P2 · a real home page (source-control panel / recent captures / pending approvals / git status)
- [x] P2 · concurrency control (git worktree isolation + a limit on simultaneous tasks, fixing shared-workspace write conflicts at the root; this replaces the earlier "write-conflict detection" item)
- [x] P2 · theme/skin system (theme.json token overrides + theme.css full makeovers + backgrounds; import/export/persistence)
- [ ] P2 · desktop shell (Tauri v2 sidecar —— the distribution layer, scheduled after the core loop is stable + the command-level allowlist; trigger signal: "two terminal commands + a browser" gets annoying, or people unfamiliar with dsh need to use it)

**Architecture evolution (engine plugins)**:
- [x] Migration decision: standalone ACP client → engine-ecosystem plugin form (v1 archived on the `archive/v1-acp-client` branch + the `v1-acp-client` tag)
- [x] D3-1 gateway first: an HTTP server inside the engine process (the official dsh-host-webserver)
- [x] D3-2 orchestration moved in: tasks driven by agents.create/followup (zero ACP patches)
- [x] D3-3 observation moved in: live session/event stream (replaces JSONL tail polling)
- [x] D3-4 business logic as plugins: approvals (approval answerer) / knowledge base (in-engine distill) / worktree isolation
- [x] D3-5a engine-side cleanup: deleted 3 ACP patches, merged the business plugins into the main composition
- [x] B1 API surface completed: all 28 endpoints accepted (projects/cards/tasks/chats/approvals/kb/metrics/experiments/fs/presets)
- [x] B2 frontend switchover: Vite proxy → engine, WS/SSE live event stream, page rendering verified via CDP
- [x] server-ts retirement cleanup (the v1 standalone service was deleted; history kept on the archive/v1-acp-client branch + the v1-acp-client tag)

**Migration gaps filled (v1 capabilities that didn't come along during the plugin migration, inventoried 2026-08)**:
- [x] D3-6 acceptance gate moved in: `evidence.ts` (take a git snapshot for the approver when a task is Done) + `verify.ts` (run the card's acceptance command, decided by exit code) → added to the approval flow
- [x] D3-7 cost pricing moved in: `pricing.ts` peak/off-peak pricing → real metrics `cost` (previously hard-coded to 0, which made the metric curves meaningless)
- [x] D3-8 vector retrieval moved in: `embedding.ts` (bge-small-zh semantic channel) → hybrid retrieval restored (previously rule-based only)
- [x] D3-9 context assembly moved in: `assembly.ts` → at task start, hybrid-retrieval hits + a stable prefix block are assembled into the first prompt (with debt demotion; the brief snapshot goes into metrics and is shown in the frontend brief tab)

**Design reference (2026-09): [WikiSkill](https://arxiv.org/abs/2608.27454) (Google, arXiv:2608.27454)** —— compiling agent experience into a persistent knowledge layer so skills get stronger with use (three layers: raw trajectories / a wiki of patterns + anti-patterns + applicability / skills as executable handbooks). The lightweight tier has landed: knowledge entries gain `anti_patterns` + `applicability`, distill extracts them automatically, they are injected along with hits at assembly time, and the frontend detail view shows them. Key open item: the executor should run an "internalized skill" rather than querying the wiki directly (open wiki access at inference time actually hurts generalization) —— which corresponds to a future "knowledge → project-level executable skill" layer.

**In-house (2026-09): CWL structured context eviction (standalone plugin [`dsh-cwl`](https://github.com/kalifun/dsh-cwl), paradigm from [arXiv:2606.11213](https://arxiv.org/abs/2606.11213))** —— beyond summary compression: the trajectory is automatically derived into a typed episode graph (expl exploration / act actions + dependencies); an `agent/pre-step` waterfall checks the token budget before every LLM call, and above the threshold uses surface replace to **deterministically strip** the oldest completed act segments (zero LLM calls, no summary hallucination, causal structure preserved, user messages never evicted). This differs from the community's summary-based plugins (ACP); it ships `cwl_mark`/`cwl_recall` tools (active annotation + on-demand recall after eviction). The eviction mechanism is implemented and validated (two rounds of experiments: input -64%, steps -13%); the general capability is published as a standalone plugin and the engine consumes it as a dependency.

> Status baseline: verified against the code in 2026-08 (the README checkboxes are a snapshot; the repository is the source of truth for how interfaces/services evolve).

## License

MIT (the dsh engine is MIT, see [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness))
