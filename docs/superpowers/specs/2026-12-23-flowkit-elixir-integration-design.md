# FlowKit Elixir executor integration with Deepkode — design

**Status:** Draft for review. No implementation is authorized by this document.
**Date:** 2026-12-23
**Approach:** Incremental sidecar integration into current Deepkode RC3 + local directory mode.

## 1. Goal

Add a working FlowKit-backed workflow to Deepkode without replacing Deepkode's existing projects, cards, DSH agents, model-provider settings, local-directory handling, or task UI.

A Deepkode workflow card starts one pinned FlowKit run. FlowKit owns durable stage transitions, orchestration plan/task/synthesis state, branch fan-out/join, retries, cancellation, and recovery. Deepkode owns the work inside activities: triage, code assessment/correction, Superpowers-style planning, todo/subagent execution, tests/evidence, and UI.

The first workflow covers:

```
triage -> assess code (bounded revision loop) -> plan/todo -> execute subagents -> done|failed
```

## 2. Verified starting points

- FlowKit Elixir executor worktree: `/home/appadmin/workspace/flowkit-elixir-plan`
  - branch `feat/elixir-executor`, HEAD `264a950` (synchronized with `origin/feat/elixir-executor`)
  - verified suite: `flowkit_lang` 18, `flowkit_store` 47, `flowkit_exec` 112 tests (4 `:interop` excluded), all 0 failures
  - format, Credo, and Dialyzer clean in all three apps
- Deepkode integration worktree: `/home/appadmin/workspace/deepkode-flowkit`
  - branch `feat/flowkit-elixir-integration` created from `feat/deepkode-local-mode` @ `3ce3a3e`
- Deepkode RC3 runs on Node (`dsh/rc3/deepkode-rc3.mjs`) with owner auth, local directory mode, SQLite board/evidence storage, and DSH sessions.
- The current FlowKit gRPC service covers only the portable `Runtime` path (`StartRun`, signal, poll/tick, cancel, status, stream). Full-FlowDefinition kernel start/update and durable branch-task work are implemented internally (`Runtime.start_kernel`, `Recovery.pump_in`, `Branch.claim/attempt_outcome/complete`) but are not exposed through the service.
- The older Spec C (`docs/specs/001-deepcode-flowkit-execution-plane.md`) targets Temporal + Python DeepCode and is not the design for this integration.

## 3. Architecture and ownership

```
Browser / Deepkode UI (127.0.0.1:3081)
  |
Deepkode Node RC3 + local mode
  projects/cards/DSH agents/providers/local policy/evidence/UI
  FlowKit gRPC client + workflow driver
  FlowKit activity callback server (owner-only Unix socket)
  |  gRPC over owner-only Unix socket
  v
FlowKit Elixir/OTP executor sidecar
  flowkit_lang / flowkit_store / flowkit_exec
  FlowKit gRPC service + kernel work surface
  activity handler adapters -> Deepkode callback server
  |
PostgreSQL 16 (FlowKit workflow database/schema)
```

### Ownership

| Area | Owner |
|---|---|
| Definition validation/hash/pin, stages, gates/rules/guards, SLAs, run/task/branch/join state, leases, retry, cancel, recovery | FlowKit |
| Projects, cards, workspaces, DSH sessions/subagents, provider/model credentials, triage/assess/plan/todo content, tests/evidence, UI projections | Deepkode |
| Socket/protocol transport, operation identity, typed errors between the two | Bridge contract |

FlowKit does not choose models or execute Deepkode agents. Deepkode does not implement a second workflow state machine; FlowKit's PostgreSQL run snapshot is authoritative for workflow status and history.

## 4. Workflow definition (MVP)

A checked-in canonical JSON definition is passed to `StartKernel`. Stage names map to Deepkode workflow card states. Definition shape:

```json
{
  "id": "deepkode-engineering",
  "version": 1,
  "roles": ["system"],
  "initialStage": "triage",
  "initialStatus": "pending",
  "stages": {
    "triage": {
      "steady": true,
      "entry": [
        {"kind": "system", "ref": "triage"},
        {"kind": "rule", "ref": "routeTriage"}
      ],
      "actions": {
        "proceed": {"to": "assess", "kind": "system"},
        "reject": {"to": "failed", "kind": "system"}
      }
    },
    "assess": {
      "steady": true,
      "entry": [
        {"kind": "system", "ref": "assess_code"},
        {"kind": "rule", "ref": "routeAssess"}
      ],
      "actions": {
        "proceed": {"to": "execute", "kind": "system"},
        "revise": {"to": "assess", "kind": "system"},
        "block": {"to": "failed", "kind": "system"}
      }
    },
    "execute": {
      "steady": true,
      "sla": {"after": "6h", "escalate": {"action": "fail"}},
      "entry": [
        {"kind": "orchestrate", "ref": "engineering", "gate": "auto", "decide": "allTasksCompleted"}
      ],
      "actions": {
        "complete": {"to": "done", "kind": "system"},
        "fail": {"to": "failed", "kind": "system"}
      }
    },
    "done": {"final": true},
    "failed": {"final": true}
  }
}
```

Handler behaviour supplying the facts/actions:

- `ref=triage` returns `{"triage": {"route": "proceed|reject", "summary": "..."}}`.
- rule `routeTriage` returns `proceed` when `facts.triage.route == "proceed"`, otherwise `reject`.
- `ref=assess_code` returns `{"assess": {"verdict": "proceed|revise|block", "round": N, "findings": "..."}}`. Deepkode caps the loop by `subject.maxAssessRounds` (default 3); `round` starts at 1.
- rule `routeAssess` returns the verdict (`proceed`, `revise`, or `block`); `revise` re-enters the same stage and increments the entry epoch.
- orchestrate registration `engineering`: agents `["coder", "tester"]`, `maxTasks: 8`, `maxConcurrency: 2`, `failFast: false`, `maxOutputBytes: 65536`.
- `plan` returns `{"tasks": [{"id": "...", "agent": "coder|tester", "input": {...}}]}` with unique task ids. Multiple plans are represented by grouping/naming inside tasks; FlowKit's one-active-plan-per-run limit remains a retained gap.
- `kernel.branch_task` receives the planned task input plus `taskId`, `agent`, `entryEpoch`, `stepIndex`.
- `synthesize` returns `{"output": {"summary": "...", "evidence": [...]}}`.
- rule `allTasksCompleted` returns `complete` when every task status is `completed`, otherwise `fail`.

The definition is vetted/compiled as FlowKit canonical JSON. No user-supplied YAML enters the service.

## 5. FlowKit service contract additions

Add to `proto/flowkit_executor.proto`:

- `rpc StartKernel(StartRunRequest) returns (StartRunResponse)` — reuses start message shapes; `definition_json` carries the full FlowDefinition and `input_json` carries `subject`.
- `rpc Work(WorkRequest) returns (WorkResponse)`:
  - `WorkRequest`: `namespace` (1), `run_id` (2), `worker` (3).
  - `WorkResponse`: `run_json` (1), `worked` (2, bool).
  - One call performs one unit for a kernel run: claim/attempt/complete one branch task if available; otherwise run `Recovery.pump_in` for the run. `worked=true` when state changed or a branch task was executed. This wraps existing `Branch` and `Recovery` operations; it adds no workflow semantics.

Service config gains an optional `runtime_factory` (`fn %{namespace, run_id, subject} -> Runtime.t()`); `StartKernel` builds the runtime from it and `Work` rebuilds it from the stored run input. Existing portable RPCs continue using the configured static runtime.

### Remote activity bridge

When configured with `FLOWKIT_ACTIVITY_SOCKET`, the FlowKit service builds per-run handler closures that send newline-delimited JSON requests over a Unix socket to Deepkode and wait for one response line:

```json
{"v":1,"token":"...","context":{"namespace":"deepkode","runId":"...","subject":{}},"handler":"kernel.system_step","input":{}}
{"ok":true,"output":{}}
{"ok":false,"error":"message","retryable":true}
```

The token is compared in constant time. Request/response lines are capped at 1 MiB; default wait is 30 minutes, configurable by `FLOWKIT_ACTIVITY_TIMEOUT_MS`. `kernel.rule:*` responses return `{"action":"..."}` or `{"action":null}`. The socket must be mode 0600 under an owner-only directory.

### Driver and recovery

Deepkode Node runs one bounded driver per active run:

1. `StartKernel` (async, so the HTTP request does not block on the first activity).
2. While snapshot status is `Running`: call `Work`; when no work is ready, call `Tick` (SLA), then sleep with bounded backoff and retry `Work`. Stop on terminal status or explicit cancel.
3. Status and history are read from FlowKit via `Status`/`StreamEvents`; the driver only holds an in-memory scheduling cursor.

Crash/restart behavior:

- Restarting Node or BEAM loses no run state; PostgreSQL holds pins, interpreter state, plans, tasks, joins, and history.
- If Node restarts mid-activity, FlowKit lease/heartbeat fencing applies; Node activity calls are keyed by `namespace/runId/handler/operation identity`, and Deepkode reuses its recorded session/evidence mapping when the same activity is replayed.
- If BEAM restarts while a Deepkode activity is running, the callback connection drops and the handler returns a retryable failure; the run stays durable and the retried activity resolves to the same Deepkode operation key.
- `Cancel` is called durably first; FlowKit fences later commits, and Deepkode cancels matching live DSH sessions and releases local workspace leases.

## 6. Deepkode contracts

### Configuration

Integration is off unless `DEEPKODE_FLOWKIT_SOCKET` is set. When enabled:

- `DEEPKODE_FLOWKIT_ACTIVITY_SOCKET` defaults to `<state>/flowkit-activity.sock`; `DEEPKODE_FLOWKIT_ACTIVITY_TOKEN` is required.
- `DEEPKODE_FLOWKIT_NAMESPACE` defaults to `deepkode`.
- `DEEPKODE_FLOWKIT_HANDLER_REGISTRY_VERSION` defaults to `deepkode-v1`.
- BEAM runner reads `FLOWKIT_POSTGRES_URL`, `FLOWKIT_SERVICE_SOCKET`, `FLOWKIT_ACTIVITY_SOCKET`, `FLOWKIT_ACTIVITY_TOKEN`, optional `FLOWKIT_SCHEMA` (default `flowkit_deepkode`).
- If enabled configuration is incomplete, workflow routes fail with `FLOWKIT_UNAVAILABLE` (503); ordinary Deepkode features still start.

### Storage

Deepkode SQLite remains the owner of UI mapping and sessions. Add `workflow_runs`:

- `run_id TEXT PRIMARY KEY`
- `namespace TEXT NOT NULL`
- `card_id TEXT NOT NULL`
- `project_id TEXT NOT NULL`
- `status TEXT NOT NULL`
- `stage TEXT NOT NULL`
- `run_json TEXT NOT NULL`
- `created_at INTEGER NOT NULL`
- `updated_at INTEGER NOT NULL`
- unique `(namespace, card_id)` for the MVP one-workflow-per-card rule.

Deepkode also keeps an internal map under `workflow_runs.run_json`/`workflow_context` (SQLite) of activity operation key to DSH session/turn or result, for retry idempotency and evidence. Large diffs/logs stay in files/session logs; activity responses carry bounded JSON and refs.

### API and UI

- `POST /api/projects/:pid/workflows` body `{title, description, confirm_local?}`:
  - owner auth and existing local-mode confirmation/workspace checks apply;
  - creates a Deepkode card record (same cards/storage shape) with `kind: "workflow"`;
  - starts the pinned FlowKit run and returns `202 {card_id, run_id}`.
- `GET /api/workflows/:run_id` returns the Deepkode linkage plus latest FlowKit snapshot stage/status/tasks/history summary.
- `POST /api/workflows/:run_id/cancel` calls FlowKit `Cancel` and the local Deepkode cancel path.
- Existing `GET /api/cards`, `GET /api/cards/:id` include a `workflow` summary when a run is linked; no existing task/card behavior changes when the integration is disabled.
- Minimal UI: workflow card badge, stage/status/task list, cancel action, and existing card detail view.

### Activities (MVP)

Deepkode's activity server dispatches by handler name using `subject.workspace`, `subject.projectId`, `subject.cardId`, and its model route/provider settings:

- `triage`: inspect the card/project and produce the triage JSON fact. If analysis cannot complete, return a retryable error; invalid JSON returns a non-retryable error.
- `assess_code`: inspect repository state and checks; if `round < maxAssessRounds`, return `revise` with findings and a corrective action prompt; when clean, return `proceed`; when the bound is reached and still failing, return `block`.
- `plan`: run the Superpowers-brainstorm planner with the accumulated triage/assessment context and return the validated task list (unique ids, allowed agents, bounded count).
- `branch_task`: run the specific subagent task in the resulting task workspace through Deepkode's DSH agent path, collect result/ref/evidence; retries reuse the same activity key/session mapping.
- `synthesize`: summarize branch results and evidence into bounded JSON.
- rules `routeTriage`, `routeAssess`, `allTasksCompleted`: evaluate the definition facts/task statuses and return the action string.

Activity inputs are data; plans and subagent outputs are bounded JSON. No raw provider credentials cross the socket or enter FlowKit state. Local mode acquires the existing workspace lease and serializes file-writing subagents (`maxConcurrency: 1` when local mode is active); standard mode follows FlowKit's concurrency limit.

## 7. Failure semantics

- FlowKit infrastructure/configuration missing: workflow routes fail closed with `503 FLOWKIT_UNAVAILABLE`; existing Deepkode behavior remains available.
- Activity returns `{"ok":false,"retryable":true}` or timed out: FlowKit's retry budget applies; Deepkode resolves the same operation key to the same session when retried.
- Activity returns a non-retryable error or plan degrades: the workflow transitions to `failed` (or remains visibly blocked for human intervention; MVP returns failed for invalid plan/assessment block).
- No claimable work for a running run that is not waiting/terminal: driver backs off, calls `Tick`, and reports `stalled` after the bounded retry window without deleting the run.
- Node crash: restart resumes driver from durable snapshot.
- BEAM crash: restart recreates service; runs continue from PostgreSQL; driver reconnects.
- Cancellation: FlowKit marks cancelled first; late activity completions are fenced; Deepkode interrupts mapped DSH sessions and frees workspace leases.

## 8. Security and local mode

- Unix sockets are owner-only (`0700` directory, `0600` socket); token required for callback. No TCP listener, no distributed Erlang.
- `confirm_local` is still required in local mode; the existing project/root/overlap/protected-path validation applies before starting a workflow.
- Activity requests never contain provider credentials; providers stay in Deepkode.
- Workflow cards obey existing local-mode read/write tool restrictions and single-writer lease rules; local mode uses `maxConcurrency: 1` for branch tasks.

## 9. Verification and acceptance

Required final gates:

- FlowKit side: existing `flowkit_lang`/`flowkit_store`/`flowkit_exec` suites stay green; new kernel service and remote bridge tests green; format/Credo/Dialyzer clean.
- Deepkode side: new workflow unit tests green; existing local/auth/session tests green; web build passes.
- End-to-end integration test (`dsh/rc3/integration-flowkit.mjs`):
  - starts disposable PostgreSQL 16 + real Elixir FlowKit service + Deepkode with mock SSE model;
  - creates a workflow card; proves triage/assess/plan/branch tasks/synthesis/done through FlowKit;
  - proves a repair iteration (`revise`) is bounded and reaches `proceed`;
  - proves parallel branch execution, exactly one join, one terminal status;
  - kills and restarts BEAM between plan and completion; status/history recover from PostgreSQL and run completes;
  - proves cancel fences late work/turns;
  - exercises local-mode confirmation and one-writer behavior.
- `git diff --check` clean.

## 10. Non-goals / retained gaps

- No replacement of Deepkode's existing project/card/task engine or UI.
- No intake channels, memory service, multi-tenant, deployment automation, or hosted CI proof in this iteration.
- FlowKit retains one active orchestration plan per run and unbounded kernel event history; both are documented FlowKit gaps, not Deepkode work.
- Multiple independent plans are modeled as grouped tasks in one plan for MVP.
- No native-v2 branch execution across mixed Rust/Elixir fleets; this integration is Elixir-only native v2.

## 11. Key files

FlowKit worktree (`/home/appadmin/workspace/flowkit-elixir-plan`):

- `proto/flowkit_executor.proto`
- `apps/flowkit_exec/lib/flowkit_exec/service/{handler,grpc_server}.ex`
- `apps/flowkit_exec/lib/flowkit_exec/service/pb/flowkit_executor/flowkit_executor.pb.ex`
- `apps/flowkit_exec/lib/flowkit_exec/remote_activity.ex` (new)
- `apps/flowkit_exec/lib/flowkit_exec/deepkode_service.exs` or runner (new)
- `clients/node/lib/{messages,wire}.mjs` (reused/vendored)

Deepkode worktree (`/home/appadmin/workspace/deepkode-flowkit`):

- `dsh/rc3/flowkit-client.mjs`, `flowkit-activity-bridge.mjs`, `flowkit-workflow.js`, `flowkit-agent.js` (new)
- `dsh/rc3/workflows/deepkode-engineering.flow.json` (new)
- `dsh/deepkode-storage.js` (workflow_runs/context tables)
- `dsh/rc3/deepkode-api.js`, `deepkode-rc3.mjs`, `deepkode-tasks.js` (integration hooks)
- `web/src/api/client.ts`, `web/src/views/TaskDetailDrawer.tsx` (minimal workflow display)
- `dsh/rc3/integration-flowkit.mjs` (new end-to-end harness)
