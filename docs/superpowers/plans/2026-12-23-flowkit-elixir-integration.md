# FlowKit Elixir Executor Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an incremental, opt-in sidecar integration so Deepkode RC3 workflow cards run a pinned FlowKit definition on the Elixir FlowKit executor over a local gRPC Unix socket, with Deepkode executing triage, assessment, planning, subagent tasks, and synthesis.

**Architecture:** Deepkode Node remains the UI, project/card/session owner, provider/model owner, and activity executor. A co-located Elixir/OTP FlowKit executor service owns durable workflow state in PostgreSQL; its kernel work surface drives full `FlowDefinition` runs and branch fan-out/join. A private JSON-lines activity bridge invokes Deepkode activities from BEAM handlers with bound run context.

**Tech Stack:** Node 24.22.3, pnpm 12.9.0, DSH 0.3.0-rc.3, React/Vite, better-sqlite3, Node test runner; Elixir 1.18.3 / OTP 27, Mix, Ecto/Postgrex, gRPC, PostgreSQL 16.

**Spec:** [FlowKit Elixir integration design](../specs/2026-12-23-flowkit-elixir-integration-design.md)

**Status:** Implementation plan for review. No code execution, commit, deployment, or release is authorized by writing this plan.

## Global Constraints

- **Repositories/worktrees:** Deepkode worktree root is `/home/appadmin/workspace/deepkode-flowkit` (branch `feat/flowkit-elixir-integration`, based on `feat/deepkode-local-mode`). Paths prefixed `flowkit:` are relative to `/home/appadmin/workspace/flowkit-elixir-plan` (`feat/elixir-executor` @ `264a950`). Do not modify `/home/appadmin/workspace/deepkode` or `/home/appadmin/workspace/deepkode-local-mode`.
- Integration is off unless `DEEPKODE_FLOWKIT_SOCKET` is set. When disabled, existing project/card/task/local-mode behavior must be unchanged and workflow routes return `503 { error: "FlowKit executor is unavailable", code: "FLOWKIT_UNAVAILABLE" }`.
- Use only owner-only Unix sockets (`0700` directory, `0600` socket) and the shared callback token; never add a TCP listener or distributed Erlang. Never expose provider credentials or API keys to FlowKit state, logs, or sockets.
- Local mode keeps its existing `confirm_local` requirement, canonical workspace checks, protected-path checks, and single-writer lease rules; FlowKit branch concurrency is `1` in local mode.
- FlowKit owns definitions, transitions, gates/rules, retries, leases, branch plans/joins, recovery, and run history. Deepkode owns projects/cards/workspaces/DSH agents/models/prompts/evidence/UI and activity implementations. Do not move business rules into FlowKit core.
- No new npm dependencies or Hex dependencies are required for this plan. Reuse Node built-ins (`node:net`, `node:crypto`, `node:child_process`) and vendor the existing dependency-free FlowKit Node wire/message client from `flowkit:clients/node/lib/`.
- Tests use disposable PostgreSQL 16 containers and temporary directories only; never use live project folders, real provider keys, or production state. Elixir commands require `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8`.
- Run Deepkode commands through `mise exec --` from the Deepkode worktree root. Run FlowKit commands from the named app directory (`flowkit:apps/...`). Do not stage or commit until execution is authorized.

---

### Task 1: Expose FlowKit kernel start and branch work through the executor service

**Files:**
- Modify: `flowkit:proto/flowkit_executor.proto`
- Modify: `flowkit:apps/flowkit_exec/lib/flowkit_exec/service/pb/flowkit_executor/flowkit_executor.pb.ex`
- Modify: `flowkit:apps/flowkit_exec/lib/flowkit_exec/service/{service.ex,grpc_server.ex,handler.ex}`
- Test: `flowkit:apps/flowkit_exec/test/kernel_service_test.exs` (new)

**Interfaces:**
- Produces `Executor.StartKernel(StartRunRequest) → StartRunResponse` and `Executor.Work(WorkRequest) → WorkResponse`.
- `WorkRequest`: `namespace` (1, string), `run_id` (2, string), `worker` (3, string). `WorkResponse`: `run_json` (1, string), `worked` (2, bool).
- `Service` config gains optional `runtime_factory: fn %{namespace: String.t(), run_id: String.t(), subject: map()} → FlowkitExec.Runtime.t()`.
- `Handler.work/2` performs one kernel work unit: claim/attempt/complete one branch task when available; otherwise pump the run; returns the latest canonical run JSON and `worked`.

- [ ] **Step 1: Write the failing service-kernel test**

Create `flowkit:apps/flowkit_exec/test/kernel_service_test.exs` following `service_test.exs` setup (fresh schema, disposable PostgreSQL URL, service under Supervisor). Add a test that:
1. loads `parity-outcomes.json` scenario `"orchestrate-auto"` through `FlowkitExec.FlowDefinition.OrderedJson.decode!/1`;
2. configures a `runtime_factory` returning `Runtime.new(store, clock: ManualClock.clock(clock), registry: ctx.registry, native_v2: true)`;
3. calls `Handler.start_kernel/2` with the scenario definition and subject as JSON;
4. asserts the response snapshot is `Running` with a live `branches` plan;
5. calls `Handler.work/2` with worker `"kernel-test-worker"` until no branch work remains, calling `Handler.tick/2` for due SLA, then asserts the snapshot is `Completed` and branch/join task rows exist.

Use this core assertion shape in the test:

```elixir
started = Handler.start_kernel(stream, %FlowkitExecutor.StartRunRequest{
  namespace: "kernel-svc",
  run_id: "kernel-1",
  definition_json: Jason.encode!(scenario["definition"]),
  input_json: Jason.encode!(scenario["subject"])
})

assert Jason.decode!(started.run_json)["status"] == "Running"
assert is_map(Jason.decode!(started.run_json)["branches"])

worked = Handler.work(stream, %FlowkitExecutor.WorkRequest{
  namespace: "kernel-svc", run_id: "kernel-1", worker: "kernel-test-worker"
})

assert worked.worked == true
```

- [ ] **Step 2: Run RED**

Run from `flowkit:apps/flowkit_exec`:

```bash
LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
FLOWKIT_TEST_POSTGRES_URL=postgresql://postgres@127.0.0.1:<port>/postgres \
mix test test/kernel_service_test.exs --warnings-as-errors
```

Expected: compile/test failure because `StartKernel`, `WorkRequest`, `WorkResponse`, and `Service` `runtime_factory` do not exist.

- [ ] **Step 3: Add the wire contract**

Append to `flowkit:proto/flowkit_executor.proto`:

```proto
rpc StartKernel(StartRunRequest) returns (StartRunResponse); // full FlowDefinition, input_json = subject
rpc Work(WorkRequest) returns (WorkResponse);

message WorkRequest {
  string namespace = 1;
  string run_id = 2;
  string worker = 3;
}

message WorkResponse {
  string run_json = 1;
  bool worked = 2;
}
```

Mirror the same fields in `flowkit_executor.pb.ex` (`WorkRequest`, `WorkResponse`) and register both RPCs in `FlowkitExecutor.Executor.Service` and `GrpcServer.build/0`.

- [ ] **Step 4: Implement the handler and per-run runtime factory**

In `service.ex`, accept/validate `runtime_factory` as an optional function of arity 1; store it in the service `:persistent_term` configuration alongside `runtime`. In `handler.ex` add `runtime_for/4` which calls the factory when present and falls back to the static runtime otherwise.

Add `start_kernel/2`:

```elixir
def start_kernel(stream, request) do
  base = runtime!(stream)
  definition = decode_json!(request.definition_json)
  subject = decode_json!(request.input_json)
  runtime = runtime_for(stream, request.namespace, request.run_id, subject)

  %StartRunResponse{}
  |> put_run(fn ->
    Runtime.start_kernel(runtime, definition, request.run_id, subject, request.namespace)
  end)
end
```

Add `work/2` wrapping existing engine operations only:

```elixir
def work(stream, request) do
  base = runtime!(stream)
  namespace = request.namespace
  run_id = request.run_id
  worker = request.worker

  with {:ok, before} <- read_run(base, namespace, run_id),
       :ok <- ensure_kernel_run(before) do
    runtime = runtime_for(stream, namespace, run_id, before["input"] || %{})

    case FlowkitExec.Branch.claim(runtime, namespace, run_id, worker) do
      {:ok, nil} ->
        put_work(stream, fn ->
          with {:ok, after_run} <- FlowkitExec.Recovery.pump_in(runtime, namespace, run_id) do
            %FlowkitExecutor.WorkResponse{
              run_json: canonical!(after_run),
              worked: after_run["revision"] != before["revision"]
            }
          end
        end)

      {:ok, task} ->
        with {:ok, current} <- read_run(base, namespace, run_id),
             {:ok, outcome} <- FlowkitExec.Branch.attempt_outcome(runtime, task, current),
             outcome <- normalize_branch_outcome(outcome),
             {:ok, %{run: committed}} <- FlowkitExec.Branch.complete(runtime, task, outcome) do
          %FlowkitExecutor.WorkResponse{run_json: canonical!(committed), worked: true}
        end

      {:error, error} ->
        raise_rpc(error)
    end
  end
end
```

`normalize_branch_outcome/1` must convert a bare `{:error, message}` handler result to `{:error, FlowkitExec.ActivityError.failed(message)}` while preserving existing `ActivityError` values. Ensure `read_run/3`, `ensure_kernel_run/1`, and `put_work/2` return typed store errors via `raise_rpc/1`.

- [ ] **Step 5: Run GREEN and regressions**

Run:

```bash
LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
FLOWKIT_TEST_POSTGRES_URL=postgresql://postgres@127.0.0.1:<port>/postgres \
mix test test/kernel_service_test.exs test/service_test.exs --warnings-as-errors
```

Expected: all tests pass, including the existing E18 service suite.

- [ ] **Step 6: Commit this lane (only when execution is authorized)**

```bash
cd /home/appadmin/workspace/flowkit-elixir-plan
git add proto/flowkit_executor.proto \
  apps/flowkit_exec/lib/flowkit_exec/service/service.ex \
  apps/flowkit_exec/lib/flowkit_exec/service/grpc_server.ex \
  apps/flowkit_exec/lib/flowkit_exec/service/handler.ex \
  apps/flowkit_exec/lib/flowkit_exec/service/pb/flowkit_executor/flowkit_executor.pb.ex \
  apps/flowkit_exec/test/kernel_service_test.exs
git commit -m "feat(elixir): expose kernel start and durable work through service"
```

---

### Task 2: Add the FlowKit→Deepkode remote activity bridge and service runner

**Files:**
- Create: `flowkit:apps/flowkit_exec/lib/flowkit_exec/remote_activity.ex`
- Create: `flowkit:apps/flowkit_exec/lib/flowkit_exec/deepkode_handlers.ex`
- Create: `flowkit:apps/flowkit_exec/scripts/deepkode_service.exs`
- Test: `flowkit:apps/flowkit_exec/test/remote_activity_test.exs` (new)

**Interfaces:**
- `FlowkitExec.RemoteActivity.call(socket_path, token, context, handler, input, timeout_ms)` sends one newline-delimited JSON request over a Unix socket and returns `{:ok, output_map_or_nil}` or `{:error, message}`.
- `FlowkitExec.DeepkodeHandlers.registry(context, socket_path, token, timeout_ms)` returns a `FlowkitExec.Registry` versioned `"deepkode-v1"` with handlers for `kernel.system_step`, `kernel.ai_step`, `kernel.plan`, `kernel.branch_task`, `kernel.synthesize`, and rules `routeTriage`, `routeAssess`, `allTasksCompleted`.
- `scripts/deepkode_service.exs` reads `FLOWKIT_POSTGRES_URL`, `FLOWKIT_SERVICE_SOCKET`, `FLOWKIT_ACTIVITY_SOCKET`, `FLOWKIT_ACTIVITY_TOKEN`, `FLOWKIT_SCHEMA` (default `flowkit_deepkode`), starts `FlowkitStore.Repo`, connects the store, and starts `FlowkitExec.Service` with a `runtime_factory` bound to the incoming run context.

- [ ] **Step 1: Write the failing remote-bridge test**

Use an in-test Unix TCP listener (`:gen_tcp.listen(0, [:binary, ifaddr: {:local, socket_path}, packet: :line, active: false])`) as a fake Node server. Test:
1. a happy call sends `v=1`, token, context, handler, input and returns `{:ok, %{"facts" => "ok"}}`;
2. wrong/error response returns `{:error, "boom"}`;
3. a socket timeout returns `{:error, _}` within the deadline;
4. `DeepkodeHandlers.registry/4` exposes all seven configured handler keys and `deepkode-v1` version.

Use request/response assertions in this shape:

```elixir
{:ok, sock} = :gen_tcp.accept(listener)
{:ok, line} = :gen_tcp.recv(sock, 0, 1_000)
request = Jason.decode!(line)
assert request["v"] == 1
assert request["handler"] == "kernel.system_step"
assert request["context"]["runId"] == "run-1"
assert request["input"]["ref"] == "triage"
:gen_tcp.send(sock, [Jason.encode!(%{"ok" => true, "output" => %{"triage" => %{"route" => "proceed"}}}), "\n"])
```

- [ ] **Step 2: Run RED**

```bash
cd /home/appadmin/workspace/flowkit-elixir-plan/apps/flowkit_exec
LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 mix test test/remote_activity_test.exs --warnings-as-errors
```

Expected: modules `FlowkitExec.RemoteActivity` / `FlowkitExec.DeepkodeHandlers` are undefined.

- [ ] **Step 3: Implement the Unix JSON-lines client**

Create `remote_activity.ex` with:

```elixir
defmodule FlowkitExec.RemoteActivity do
  @max_line 1_048_576

  def call(socket, token, context, handler, input, timeout_ms \\ 1_800_000) do
    payload = Jason.encode!(%{
      "v" => 1, "token" => token, "context" => context,
      "handler" => handler, "input" => input
    })

    with {:ok, sock} <- :gen_tcp.connect({:local, socket}, 0,
           [:binary, packet: :line, active: false, packet_size: @max_line], 5_000),
         :ok <- :gen_tcp.send(sock, [payload, "\n"]),
         {:ok, line} <- :gen_tcp.recv(sock, 0, timeout_ms) do
      :gen_tcp.close(sock)

      case Jason.decode(String.trim_trailing(line, "\n")) do
        {:ok, %{"ok" => true, "output" => output}} -> {:ok, output}
        {:ok, %{"ok" => false, "error" => message}} when is_binary(message) -> {:error, message}
        _ -> {:error, "invalid activity response from Deepkode"}
      end
    else
      {:error, reason} -> {:error, "activity bridge error: #{inspect(reason)}"}
    end
  end
end
```

Ensure every opened socket is closed on all paths (use `try/after` or a helper). Do not log the token.

- [ ] **Step 4: Implement bound handler closures and service runner**

In `deepkode_handlers.ex`, build closures capturing `context`:

```elixir
defmodule FlowkitExec.DeepkodeHandlers do
  alias FlowkitExec.{Registry, RemoteActivity}

  @version "deepkode-v1"

  def registry(context, socket, token, timeout_ms) do
    forward = fn handler, input ->
      RemoteActivity.call(socket, token, context, handler, input, timeout_ms)
    end

    handlers = %{
      "kernel.system_step" => fn input -> forward.("kernel.system_step", input) end,
      "kernel.ai_step" => fn input -> forward.("kernel.ai_step", input) end,
      "kernel.plan" => fn input -> forward.("kernel.plan", input) end,
      "kernel.branch_task" => fn input -> forward.("kernel.branch_task", input) end,
      "kernel.synthesize" => fn input -> forward.("kernel.synthesize", input) end,
      "kernel.rule:routeTriage" => rule("routeTriage", ["proceed", "reject"], forward),
      "kernel.rule:routeAssess" => rule("routeAssess", ["proceed", "revise", "block"], forward),
      "kernel.rule:allTasksCompleted" => rule("allTasksCompleted", ["complete", "fail"], forward)
    }

    Registry.new(@version, handlers)
  end

  defp rule(name, actions, forward) do
    %{
      "actions" => actions,
      "run" => fn context ->
        case forward.("kernel.rule", Map.put(context, "rule", name)) do
          {:ok, %{"action" => action}} when action in actions -> action
          _ -> nil
        end
      end
    }
  end
end
```

The `kernel.rule` response from Deepkode uses `{"action": "proceed"}` / `{"action": null}`; wrappers fail closed to `nil`.

Create `scripts/deepkode_service.exs` with the complete lifecycle: env checks (raise on missing required vars), Repo startup and `FlowkitStore.connect`, runtime factory using `Runtime.new(store, registry: DeepkodeHandlers.registry(context, socket, token, timeout), native_v2: true)`, and `Service` child spec with `runtime: Runtime.new(store, native_v2: true)`, `runtime_factory: factory`, `socket_path`, and stream bounds. Keep the process parked on monitor until shutdown; remove the socket via `Service` terminate.

- [ ] **Step 5: Run GREEN and format**

```bash
cd /home/appadmin/workspace/flowkit-elixir-plan/apps/flowkit_exec
LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 mix test test/remote_activity_test.exs test/kernel_service_test.exs --warnings-as-errors
mix format --check-formatted
mix credo
mix dialyzer
```

- [ ] **Step 6: Commit this lane (only when execution is authorized)**

```bash
cd /home/appadmin/workspace/flowkit-elixir-plan
git add apps/flowkit_exec/lib/flowkit_exec/remote_activity.ex \
  apps/flowkit_exec/lib/flowkit_exec/deepkode_handlers.ex \
  apps/flowkit_exec/scripts/deepkode_service.exs \
  apps/flowkit_exec/test/remote_activity_test.exs
git commit -m "feat(elixir): bridge kernel handlers to Deepkode over Unix socket"
```

---

### Task 3: Add the pinned Deepkode workflow definition, storage linkage, and gRPC client

**Files:**
- Create: `dsh/rc3/workflows/deepkode-engineering.flow.json`
- Create: `dsh/rc3/flowkit-definition.js`
- Create: `dsh/rc3/flowkit-wire.mjs`, `dsh/rc3/flowkit-messages.mjs` (vendored from `flowkit:clients/node/lib/{wire,messages}.mjs`, extended with Work messages)
- Create: `dsh/rc3/flowkit-client.mjs`
- Modify: `dsh/deepkode-storage.js`
- Test: `dsh/test/flowkit-integration-foundation.test.mjs` (new)

**Interfaces:**
- `flowkit-definition.js` exports `FLOWKIT_DEFINITION` (parsed JSON from Spec §4), `FLOWKIT_DEFINITION_JSON` (string sent on the wire), and `FLOWKIT_HANDLER_REGISTRY_VERSION = 'deepkode-v1'`.
- `flowkit-client.mjs` exports `createFlowKitClient({ socketPath, timeoutMs })` returning:
  - `startKernel({namespace, runId, definitionJson, inputJson}) -> { run }`
  - `work({namespace, runId, worker}) -> { run, worked }`
  - `tick({namespace, runId}) -> { run }`
  - `status({namespace, runId}) -> { run, kernelState }`
  - `cancel({namespace, runId}) -> { run }`
  - `streamEvents({namespace, runId, sinceSequence, maxEvents, timeoutMs}, onEvent) -> Promise`
  - `close()`
  Each method parses `run_json` / `kernel_state_json` into objects.
- `Storage` adds `createWorkflowRun`, `updateWorkflowRun`, `getWorkflowRun`, `getWorkflowRunByCard`, `listWorkflowRuns`, `deleteWorkflowRun` and tables `workflow_runs` plus `workflow_activity_state` keyed by `(run_id, operation_key)`.

- [ ] **Step 1: Write failing foundation tests**

Create `dsh/test/flowkit-integration-foundation.test.mjs` using `node:test` and a temporary `Storage` DB path:
1. assert the workflow definition JSON loads and matches Spec §4 stages/actions/rules (`triage`, `assess`, `execute`, `done`, `failed`; orchestrate ref `engineering`, gate `auto`, decide `allTasksCompleted`);
2. create a workflow run row, update status/stage/run_json/context_json, reload it, and assert round-trip values and unique `(namespace, card_id)` rejection;
3. insert and read one `workflow_activity_state` row for operation key `run-1:kernel.branch_task:coder:t1`;
4. test `flowkit-client.mjs` method encoders against a fake client object/assert response parsing (no real socket needed for this step; wire round-trip is exercised in Task 8).

Use this storage shape:

```js
const run = storage.createWorkflowRun({
  run_id: 'run-1', namespace: 'deepkode', card_id: 'c-1', project_id: 'p-1',
  status: 'Running', stage: 'triage', run_json: '{}', context_json: '{}',
});
assert.equal(storage.getWorkflowRun('run-1').card_id, 'c-1');
assert.throws(() => storage.createWorkflowRun({ ...run, run_id: 'run-2' }), /UNIQUE/);
```

- [ ] **Step 2: Run RED**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-integration-foundation.test.mjs
```

Expected: missing definition module, missing Storage methods/table, missing client module.

- [ ] **Step 3: Add the definition and static loader**

Copy the exact JSON from Spec §4 into `dsh/rc3/workflows/deepkode-engineering.flow.json`. Add `flowkit-definition.js`:

```js
import { readFileSync } from 'node:fs';

export const FLOWKIT_DEFINITION_JSON = readFileSync(
  new URL('./workflows/deepkode-engineering.flow.json', import.meta.url),
  'utf8',
);
export const FLOWKIT_DEFINITION = Object.freeze(JSON.parse(FLOWKIT_DEFINITION_JSON));
export const FLOWKIT_HANDLER_REGISTRY_VERSION = 'deepkode-v1';
```

Do not mutate the definition object; the workflow service sends `FLOWKIT_DEFINITION_JSON` unchanged.

- [ ] **Step 4: Extend SQLite storage**

Add `workflow_runs` and `workflow_activity_state` to `Storage` initialization:

```sql
CREATE TABLE IF NOT EXISTS workflow_runs (
  run_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  card_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  run_json TEXT NOT NULL DEFAULT '{}',
  context_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(namespace, card_id)
);
CREATE TABLE IF NOT EXISTS workflow_activity_state (
  run_id TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, operation_key)
);
```

Implement parameterized prepared statements with `now()` timestamps matching existing `Storage` conventions. Methods return row objects with `run_json`/`context_json` parsed only in the workflow service layer, not storage.

- [ ] **Step 5: Vendor/implement the Node gRPC client**

Copy `flowkit:clients/node/lib/wire.mjs` and `messages.mjs` into `dsh/rc3/flowkit-wire.mjs` and `flowkit-messages.mjs` with a header comment naming the source commit `264a950`. Add message definitions copied from Task 1:

```js
export const WorkRequest = [
  { n: 1, name: 'namespace', type: 'string' },
  { n: 2, name: 'runId', type: 'string' },
  { n: 3, name: 'worker', type: 'string' },
];
export const WorkResponse = [
  { n: 1, name: 'runJson', type: 'string' },
  { n: 2, name: 'worked', type: 'bool' },
];
```

Update wire encode/decode to support `bool` (varint 0/1). Implement `flowkit-client.mjs` methods using `wire.unaryCall` with new methods `StartKernel` and `Work`; keep `streamEvents` wrapping `wire.streamCall`. Throw typed errors with `code` from gRPC trailers when available.

- [ ] **Step 6: Run GREEN**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-integration-foundation.test.mjs
git diff --check
```

- [ ] **Step 7: Commit this lane (only when execution is authorized)**

```bash
git add dsh/rc3/workflows/deepkode-engineering.flow.json \
  dsh/rc3/flowkit-definition.js dsh/rc3/flowkit-wire.mjs \
  dsh/rc3/flowkit-messages.mjs dsh/rc3/flowkit-client.mjs \
  dsh/deepkode-storage.js dsh/test/flowkit-integration-foundation.test.mjs
git commit -m "feat(flowkit): add pinned workflow definition, linkage storage, and client"
```

---

### Task 4: Add the Deepkode activity callback bridge and scripted activity registry

**Files:**
- Create: `dsh/rc3/flowkit-activity-bridge.js`
- Create: `dsh/rc3/flowkit-activities.js`
- Test: `dsh/test/flowkit-activity-bridge.test.mjs` (new)

**Interfaces:**
- `createFlowkitActivityBridge({ socketPath, token, handlers, timeoutMs = 1_800_000 }) -> { start(): Promise, stop(): Promise, address(): string }`.
  - Listens on a Unix socket in a private `0700` directory, chmods socket `0600`.
  - Accepts newline-delimited JSON requests up to 1 MiB.
  - Verifies `v === 1` and token equality using constant-time SHA-256 comparison.
  - Calls `handlers[request.handler]({ context, input })`, which returns `{ ok: true, output }` or `{ ok: false, error, retryable }`.
  - Writes one JSON response line; closes malformed/oversized connections with an error response where possible.
- `createScriptedActivities({ scenario })` returns the handler map (`kernel.system_step`, `kernel.ai_step`, `kernel.plan`, `kernel.branch_task`, `kernel.synthesize`, `kernel.rule`) for deterministic tests. `scenario` fields: `triage`, `assess` array, `tasks`, `synthesis`.

- [ ] **Step 1: Write failing bridge tests**

Use `node:test`, temp dir + Unix socket path:
1. start with handlers `{ 'kernel.system_step': async ({ input }) => ({ ok: true, output: { echo: input } }) }`;
2. connect with `net.connect`, send one JSON line, assert response `ok=true` and output;
3. send wrong token and assert `{ ok: false, error: /unauthorized/ }` without invoking handler;
4. send malformed JSON and oversized line; assert connection closes/error response and server remains alive;
5. stop the bridge and assert socket removed;
6. verify a scripted workflow handler returns the Spec §4 fact/task shapes and rejects an invalid plan (duplicate task id) with `retryable: false`.

- [ ] **Step 2: Run RED**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-activity-bridge.test.mjs
```

- [ ] **Step 3: Implement the bridge**

Use `node:net` and `node:crypto` only. Enforce:

```js
const expected = createHash('sha256').update(token).digest();
const actual = createHash('sha256').update(String(req.token ?? '')).digest();
if (!timingSafeEqual(expected, actual)) return send({ ok: false, error: 'unauthorized', retryable: false });
```

Dispatch handlers in `try/catch`; convert thrown errors to `{ ok: false, error: e.message, retryable: e.retryable !== false }`. Keep per-connection one request line followed by one response line; enforce the 1 MiB cap before JSON parse. Reject duplicate `start()` on a live bridge and clean up the socket on `stop()`. Do not log request tokens or inputs containing secrets.

- [ ] **Step 4: Implement scripted activities**

In `flowkit-activities.js`, implement handler dispatch by handler name:
- `kernel.system_step` switch on `input.ref`: `"triage"` returns `{ ok: true, output: { triage: { route: scenario.triage, summary: 'scripted triage' } } }`; `"assess_code"` pops the next `scenario.assess` verdict (default `proceed`) and returns `{ ok: true, output: { assess: { verdict, round: input.entry_epoch + 1, findings: 'scripted' } } }`.
- `kernel.plan` returns `{ ok: true, output: { tasks: scenario.tasks.map((t, i) => ({ id: t.id ?? `t${i + 1}`, agent: t.agent ?? 'coder', input: t.input ?? {} })) } }`; validate unique ids, nonempty, allowed agents `[coder, tester]`, and max 8; on invalid return `{ ok: false, error, retryable: false }`.
- `kernel.branch_task` returns `{ ok: true, output: { taskId: input.taskId, summary: `completed ${input.taskId}`, evidence: [] } }`.
- `kernel.synthesize` returns `{ ok: true, output: { output: { summary: scenario.synthesis ?? 'synthesis complete', results: results.length } } }` (the outer `output` is the bridge envelope; the inner `output` is the FlowKit synthesize handler shape).
- `kernel.rule` reads `context.facts`/`context.tasks`: `routeTriage` maps `facts.triage.route`; `routeAssess` maps `facts.assess.verdict`; `allTasksCompleted` returns `complete` when all tasks have status `completed` else `fail`, wrapped as `{ ok: true, output: { action } }`.

- [ ] **Step 5: Run GREEN and regressions**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-activity-bridge.test.mjs dsh/test/flowkit-integration-foundation.test.mjs
```

- [ ] **Step 6: Commit this lane (only when execution is authorized)**

```bash
git add dsh/rc3/flowkit-activity-bridge.js dsh/rc3/flowkit-activities.js \
  dsh/test/flowkit-activity-bridge.test.mjs
git commit -m "feat(flowkit): add Deepkode activity callback bridge and scripted activities"
```

---

### Task 5: Add workflow service, background driver, API routes, and configuration

**Files:**
- Create: `dsh/rc3/deepkode-flowkit.js` (DSH plugin service `deepkodeFlowkit`)
- Modify: `dsh/rc3/deepkode-rc3.mjs`, `dsh/rc3/deepkode-api.js`, `dsh/deepkode-storage.js`
- Test: `dsh/test/flowkit-workflow.test.mjs` (new)

**Interfaces:**
- Env configuration used by `deepkode-flowkit.js`:
  - `DEEPKODE_FLOWKIT_SOCKET` — integration off when unset;
  - `DEEPKODE_FLOWKIT_ACTIVITY_SOCKET` — default `<DEEPKODE_DB dir>/flowkit-activity.sock`;
  - `DEEPKODE_FLOWKIT_ACTIVITY_TOKEN` — required when enabled;
  - `DEEPKODE_FLOWKIT_NAMESPACE` — default `deepkode`;
  - `DEEPKODE_FLOWKIT_HANDLER_REGISTRY_VERSION` — default `deepkode-v1`;
  - `DEEPKODE_FLOWKIT_WORKER` — default `deepkode-node`.
- Service `deepkodeFlowkit` exposes:
  - `available() -> boolean`
  - `startWorkflow({ project, cardId, title, description, confirmLocal, activities? }) -> { runId }`
  - `getWorkflow(runId) -> object` (throws `FLOWKIT_NOT_FOUND`)
  - `cancelWorkflow(runId) -> object`
  - `resumeActiveWorkflows() / stop()`
- `startWorkflow` creates/looks up card + linkage row, starts the bounded Node activity bridge, starts `client.startKernel` asynchronously, and launches `drive(runId)`; it must not block the HTTP handler on triage/assessment activities.
- Driver loop for a run:
  ```js
  while (!stopped(runId)) {
    const { run } = await client.status({ namespace, runId });
    await persistSnapshot(runId, run);
    if (['Completed', 'Failed', 'Cancelled', 'Terminated'].includes(run.status)) return;
    const w = await client.work({ namespace, runId, worker });
    if (w.worked) continue;
    await client.tick({ namespace, runId });
    await delay(100);
  }
  ```
- API routes:
  - `POST /api/projects/:pid/workflows` accepts JSON `{ title, description, confirm_local? }`; auth gate as existing; in local mode requires `confirm_local === true`, validates `tasks.assertLocalCardReady`, and returns `202 { card_id, run_id }`; if unavailable returns `503 FLOWKIT_UNAVAILABLE`.
  - `GET /api/workflows/:runId` returns `{ run_id, card_id, project_id, status, stage, tasks, workflow, events? }`; reads current FlowKit status and updates linkage snapshot.
  - `POST /api/workflows/:runId/cancel` calls `cancelWorkflow` and returns `200 { ok: true }`.
  - Existing `GET /api/cards` / `GET /api/cards/:id` add optional `workflow: { run_id, status, stage } | null` from linkage row.

- [ ] **Step 1: Write failing workflow-service tests**

Use a fake FlowKit client object (no real BEAM) with `startKernel`, `work`, `tick`, `status`, `cancel` methods returning scripted snapshots. Test:
1. disabled configuration → `available() === false`; HTTP route returns 503 `FLOWKIT_UNAVAILABLE`;
2. enabled config missing token/socket → throws config error and workflow route 503;
3. `startWorkflow` with a scripted sequence `Running(branches)` → `Completed` loops `work` until terminal, persists final status/stage/run_json in storage, and calls `work`/`tick` bounded;
4. `cancelWorkflow` calls `client.cancel` once and updates linkage status;
5. duplicate workflow for same card/namespace returns typed 409 `WORKFLOW_ALREADY_EXISTS`;
6. local mode without `confirm_local` rejects before calling `client.startKernel`; with `confirm_local` calls existing `assertLocalCardReady`.

- [ ] **Step 2: Run RED**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-workflow.test.mjs
```

- [ ] **Step 3: Implement the DSH plugin and wiring**

Create `deepkode-flowkit.js` exporting `{ name: 'deepkode-flowkit', inject: ['deepkodeBoard', 'deepkodeStorage', 'deepkodeTasks'], apply(ctx, config) }`. Resolve activity handlers in this order: `config.activities` (tests inject `createScriptedActivities(...)`), otherwise dynamically import `./flowkit-activities.js` and call `createFlowkitActivities({ ctx, ...localConfig })`. If no implementation is available, `startWorkflow` returns a typed `FLOWKIT_ACTIVITIES_MISSING` error. For tests, also accept injected `clientFactory` and `storage` options; no scripted production default is exposed.

In `deepkode-rc3.mjs`, add `hm('flowkit', { ...localConfig, flowkit: { socket: process.env.DEEPKODE_FLOWKIT_SOCKET, ... } })` (row name `./deepkode-flowkit.js`), copy any new runtime modules in `shared`/stage list. In `deepkode-api.js`, inject `deepkodeFlowkit`; mount the three routes above behind the existing auth gate and same-origin/local-mode checks.

- [ ] **Step 4: Implement the activity bridge lifecycle and driver**

- Start the Unix callback bridge in `deepkode-flowkit.js` when enabled, before starting the service; default socket path is under the state directory; create parent with mode `0o700`; use `DEEPKODE_FLOWKIT_ACTIVITY_TOKEN`.
- On startup, call `storage.listWorkflowRuns()` and resume drivers for nonterminal rows; mark orphaned active runs via FlowKit status read and restart loops.
- On `stop()`, stop drivers first, then close bridge and client; socket files removed.
- Persist `workflow_runs` after every `startKernel`, `work`, `tick`, status poll, and terminal snapshot. Keep `workflow_activity_state` updates in the activity handler path.
- `startWorkflow` creates the card through the same `board.ensureCard`/`storage.upsertCard` shape as card creation with `kind: 'workflow'`; do not create a fake `executions` execution. Use `crypto.randomUUID()` for run id prefixed `wf-`; namespace from env.
- The HTTP handler starts work in background and returns `202` immediately; failures after acceptance are recorded on the run (`Failed`) and observable through `GET /api/workflows/:run_id`.

- [ ] **Step 5: Run GREEN**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-workflow.test.mjs \
  dsh/test/flowkit-activity-bridge.test.mjs dsh/test/flowkit-integration-foundation.test.mjs
mise exec -- node --test dsh/test/auth.test.mjs dsh/test/local-workspace-policy.test.mjs
```

- [ ] **Step 6: Commit this lane (only when execution is authorized)**

```bash
git add dsh/rc3/deepkode-flowkit.js dsh/rc3/deepkode-rc3.mjs \
  dsh/rc3/deepkode-api.js dsh/deepkode-storage.js dsh/test/flowkit-workflow.test.mjs
git commit -m "feat(flowkit): add workflow service, API, and background driver"
```

---

### Task 6: Implement real Deepkode DSH activity handlers

**Files:**
- Create: `dsh/rc3/flowkit-activities.js` (replace/extend scripted-only module with `createFlowkitActivities`)
- Modify: `dsh/rc3/deepkode-tasks.js` (add internal run helper; preserve existing card API)
- Test: `dsh/test/flowkit-dsh-activities.test.mjs` (new)

**Interfaces:**
- `createFlowkitActivities({ ctx, defaultRoute, localMode, localPolicy, localRuns, getProject })` returns handler map with same names/shapes as Task 4.
- Add `deepkodeTasks.runWorkflowAgent({ cwd, prompt, projectId, cardId, confirmLocal, purpose, modelSelection, maxTurns }) -> { sid, text, json?, changes? }`.
  - Creates a DSH session using the same `agents.create` / `createUserMessage` / local file tool setup path as `createTask`;
  - For local mode, validates project workspace, requires `confirm_local`, acquires/releases `LocalRunState` lease around the execution, and exposes only the existing scoped read/write workspace tools;
  - Waits for agent idle with a configurable timeout and returns the last assistant text; returns structured cancellation/failure errors;
  - Does not create new cards or alter `deepkodeTasks.createTask` semantics.
- Activity state key: `${context.runId}:${handler}:${context.input?.ref ?? context.input?.taskId ?? 'main'}`; same key reuses the same DSH session/result mapping in `workflow_activity_state` on retry.

- [ ] **Step 1: Write failing activity tests using a scripted DSH test double**

Use an in-process fake `agents`/`llm` fixture modeled on `dsh/rc3/integration-local.mjs` (mock SSE provider) with:
- `triage` returns JSON `{"route":"proceed","summary":"..."}`
- `assess_code` first call returns `{"verdict":"revise","findings":["missing test"]}`, second returns `{"verdict":"proceed","findings":[]}`
- `plan` returns `{{"tasks":[{"id":"t1","agent":"coder","input":{"goal":"fix"}}]}}`
- `branch_task` runs a session that writes a fixture file and returns `{"summary":"fixed","evidence":["tests passed"]}`
- `synthesize` returns `{"summary":"done","evidence":[...]}`
- `routeTriage`/`routeAssess`/`allTasksCompleted` evaluate facts/tasks correctly.
- Tests assert: invalid JSON maps to `{ ok:false, retryable:false }`; provider failure maps to `{ ok:false, retryable:true }`; same operation key after bridge restart returns replay result without starting a second session; local mode without confirmation is rejected; local lease blocks a second writer until first finishes.

- [ ] **Step 2: Run RED**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-dsh-activities.test.mjs
```

- [ ] **Step 3: Add the internal DSH run helper**

In `deepkode-tasks.js`, expose a provider method (without changing existing callers) that uses `agents.create`, sets up local tools only under the existing policy/lease rules, sends one prompt, and awaits idle. Use `SessionId`/`createUserMessage` existing imports and cleanup in `finally`. The helper must not call project-controlled shell commands in local mode; in standard mode it inherits existing card/task behavior. It returns copied session events' final assistant text and preserves session id for retry mapping.

- [ ] **Step 4: Implement DSH activities**

For each handler name, build the exact prompts/JSON validation:
- `triage`: prompt asks for a JSON object only with keys `route` (`proceed|reject`), `summary`; parse last assistant message JSON, validate; return facts `{ triage: parsed }`.
- `assess_code`: prompt includes current round and findings; ask for `{ verdict: 'proceed'|'revise'|'block', findings: [...] }`; enforce `round = Number(input.entry_epoch ?? 0) + 1` and `maxAssessRounds` from `context.subject.maxAssessRounds ?? 3`; return facts `{ assess: { ...parsed, round } }`; when round >= max and verdict is `revise`, map to `block`.
- `plan`: prompt includes triage/assessment summaries and asks for `{ tasks: [{id, agent, input}] }`; validate unique ids, allowed agents, ≤ 8 tasks, no unknown keys; return `{ ok:true, output: { tasks } }` or non-retryable invalid-plan error.
- `branch_task`: create a session for `input.taskId` with prompt from `input.input.goal` plus repo/project conventions; capture text/evidence/system result; store mapping in `workflow_activity_state`; return `{ ok:true, output: { taskId, summary, outputRef? } }`; on cancellation/error return typed error.
- `synthesize`: prompt asks for JSON `{ summary, evidence }`; validate and bound JSON bytes ≤ 65536; return `{ output: parsed }`.
- `kernel.rule`: evaluate from `context.facts`/`context.tasks` deterministically (same rules as Task 4).

- [ ] **Step 5: Run GREEN and full Deepkode tests**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/flowkit-dsh-activities.test.mjs \
  dsh/test/flowkit-workflow.test.mjs dsh/test/flowkit-activity-bridge.test.mjs
mise exec -- node --test dsh/test/auth.test.mjs dsh/test/local-file-tools.test.mjs \
  dsh/test/local-workspace-policy.test.mjs dsh/test/session-log.test.mjs
mise exec -- pnpm --dir web exec vite build
```

- [ ] **Step 6: Commit this lane (only when execution is authorized)**

```bash
git add dsh/rc3/flowkit-activities.js dsh/rc3/deepkode-tasks.js \
  dsh/test/flowkit-dsh-activities.test.mjs
git commit -m "feat(flowkit): execute workflow activities through Deepkode DSH agents"
```

---

### Task 7: Add minimal workflow card UI

**Files:**
- `web/src/api/client.ts`
- `web/src/api/workflow-client.mjs`
- `web/src/store/projection.ts`
- `web/src/components/modals/NewTaskModal.tsx`
- `web/src/views/TaskDetailDrawer.tsx`
- Test: `web/src/__tests__/workflow-client.test.mjs` (new, Node test runner with fake fetch)

**Interfaces:**
- `workflow-client.mjs` exports `startWorkflowRequest(pid, input, { fetchImpl, base })`, `getWorkflowRequest(runId, { fetchImpl, base })`, `cancelWorkflowRequest(runId, { fetchImpl, base })`; default `base = '/api'`, default `fetchImpl = fetch`. `client.ts` re-exports typed wrappers `startWorkflow`, `getWorkflow`, `cancelWorkflow`.
- Add `WorkflowSummary` (`run_id`, `card_id`, `status`, `stage`, `tasks?`), `WorkflowRunDetail`; add `getWorkflow(runId)`, `startWorkflow(pid, { title, description, confirm_local })`, `cancelWorkflow(runId)`.
- `CardDetail`/`CardState` gets optional `workflow?: WorkflowSummary | null`.
- `NewTaskModal` adds an `engine` choice (`dsh` default, `flowkit`); only `flowkit` sends `POST /api/projects/:pid/workflows` after the existing local confirmation rule; on success closes modal and opens/links card.
- `TaskDetailDrawer` renders a compact workflow panel for a linked card: stage, status, task rows, `Cancel workflow` when nonterminal; it must not alter existing execution panels.

- [ ] **Step 1: Write failing client test**

In `web/src/__tests__/workflow-client.test.mjs` (using `node:test` and a stubbed `fetchImpl`):
- `startWorkflowRequest('p-1', { title, description, confirm_local: true }, { fetchImpl })` posts to `/api/projects/p-1/workflows` with `{title,description,confirm_local:true}` and resolves `{card_id,run_id}`;
- `getWorkflowRequest('run-1', { fetchImpl })` returns parsed detail;
- `cancelWorkflowRequest('run-1', { fetchImpl })` posts to `/api/workflows/run-1/cancel` and returns `{ok:true}`;
- API error body maps to `Error` containing status/body prefix.

- [ ] **Step 2: Run RED**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test web/src/__tests__/workflow-client.test.mjs
```

Expected: missing `workflow-client.mjs` module.

- [ ] **Step 3: Implement client and minimal UI**

Add the three client functions using existing `req`/`fetch` style. In `NewTaskModal.tsx`, add an engine toggle and branch submit to `startWorkflow` with `confirm_local` from existing checkbox; show server error inline and preserve draft. In `TaskDetailDrawer.tsx`, fetch `getWorkflow(card.workflow.run_id)` when present, render stage/status/tasks and a cancel button wired to `cancelWorkflow`; keep existing task execution rendering untouched. Add the workflow summary to card detail via backend response already implemented in Task 5.

- [ ] **Step 4: Run GREEN and build**

```bash
mise exec -- pnpm --dir web exec vite build
mise exec -- pnpm --dir web exec tsc --noEmit
```

- [ ] **Step 5: Commit this lane (only when execution is authorized)**

```bash
git add web/src/api/client.ts web/src/api/workflow-client.mjs \
  web/src/store/projection.ts web/src/components/modals/NewTaskModal.tsx \
  web/src/views/TaskDetailDrawer.tsx web/src/__tests__/workflow-client.test.mjs
git commit -m "feat(flowkit): add workflow card launch and detail UI"
```

---

### Task 8: End-to-end integration harness, restart/cancel proof, and final gates

**Files:**
- Create: `dsh/rc3/integration-flowkit.mjs`
- Create: `scripts/run-flowkit-deepkode-integration.sh` (optional wrapper for disposable PG + BEAM + Node)
- Modify: `README.md`, `docs/SECURITY.md`
- Test: `dsh/rc3/integration-flowkit.mjs` (itself; run as executable test harness)

**Interfaces:**
- Harness starts disposable PostgreSQL 16 (via Docker), starts Elixir service using `flowkit:apps/flowkit_exec/scripts/deepkode_service.exs` with env:
  - `FLOWKIT_TEST_POSTGRES_URL=postgresql://postgres@127.0.0.1:<pg-port>/postgres`
  - `FLOWKIT_SERVICE_SOCKET=<temp>/flowkit.sock`
  - `FLOWKIT_ACTIVITY_SOCKET=<temp>/activity.sock`
  - `FLOWKIT_ACTIVITY_TOKEN=<random>`
  - `FLOWKIT_SCHEMA=flowkit_it_<unique>`
- Harness starts Deepkode with `DEEPKODE_FLOWKIT_SOCKET=<service socket>`, `DEEPKODE_FLOWKIT_ACTIVITY_SOCKET`, `DEEPKODE_FLOWKIT_ACTIVITY_TOKEN`, `DEEPKODE_LOCAL_MODE=1`, `DEEPKODE_FS_ROOTS=<fixture root>`, mock SSE provider config, auth fixture, and temp state/DB.
- Test cases:
  1. disabled integration returns 503 on workflow route while ordinary project/card routes work;
  2. enabled local-mode `POST /api/projects/:pid/workflows` without `confirm_local` returns 409 and no FlowKit run starts;
  3. confirmed workflow starts, reaches `Completed` through `triage -> assess (revise once) -> execute -> done`, with branch tasks `coder`/`tester` completing and `GET /api/workflows/:run_id` showing final stage/status and tasks;
  4. kill/restart the BEAM service after plan branch tasks are enqueued; Deepkode driver reconnects, status/history rehydrate from PostgreSQL, and the run completes with one join;
  5. restart Deepkode process during an active branch; driver resumes from `workflow_runs` and same activity operation key doesn't duplicate the DSH session or file writes;
  6. `POST /api/workflows/:run_id/cancel` transitions FlowKit run to `Cancelled`, aborts mapped DSH sessions, and late work is fenced;
  7. existing `integration-local.mjs --phase all` still passes; temp containers/processes/sockets/directories are removed in `finally`.

- [x] **Step 1: Write the harness skeleton and RED smoke**

Create `dsh/rc3/integration-flowkit.mjs` with helpers adapted from `integration-local.mjs` (`call`, `login`, `stop`, `start`, mock SSE server) plus spawn/stop functions for the Elixir service and disposable PG container. Start with a single assertion that workflow route is unavailable when the socket env is unset, then run:

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node dsh/rc3/integration-flowkit.mjs
```

Expected: fails at missing workflow route/service until Tasks 1–6 are wired.

- [x] **Step 2: Implement the full scenario**

Follow the sequence above with explicit waits bounded by 60 seconds; inspect FlowKit status/history through Deepkode API, not only Deepkode memory. Use the mock SSE provider to script triage/assess/plan/synthesis; branch task activities write a fixture file inside the local root and record evidence. On BEAM restart, kill the service process with `SIGTERM` after observing `branches != null` in the status projection, wait for the status endpoint to become unavailable (or the socket to disappear), restart with the same PostgreSQL URL/schema/socket path, and continue the driver.

- [x] **Step 3: Run the integration and clean up**

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node dsh/rc3/integration-flowkit.mjs
mise exec -- node dsh/rc3/integration-local.mjs --phase all
```

The script's `finally` must stop Deepkode, BEAM, and the disposable PostgreSQL container (`docker rm -f -v`) and remove its temp directory. Verify no leftover containers/sockets remain.

- [x] **Step 4: Run final gates (FlowKit side and Deepkode side)**

FlowKit side (with disposable PostgreSQL 16 URL; TLS env for store per existing suite):

```bash
cd /home/appadmin/workspace/flowkit-elixir-plan
for app in flowkit_lang flowkit_store flowkit_exec; do
  (cd "apps/$app" && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 mix test --warnings-as-errors && mix format --check-formatted && mix credo && mix dialyzer)
done
```

Deepkode side:

```bash
cd /home/appadmin/workspace/deepkode-flowkit
mise exec -- node --test dsh/test/auth.test.mjs dsh/test/local-workspace-policy.test.mjs \
  dsh/test/local-file-tools.test.mjs dsh/test/session-log.test.mjs \
  dsh/test/flowkit-integration-foundation.test.mjs dsh/test/flowkit-activity-bridge.test.mjs \
  dsh/test/flowkit-workflow.test.mjs dsh/test/flowkit-dsh-activities.test.mjs
mise exec -- pnpm --dir web exec vite build
mise exec -- pnpm --dir web exec tsc --noEmit
git diff --check
```

- [x] **Step 5: Commit docs and harness (only when execution is authorized)**

```bash
git add dsh/rc3/integration-flowkit.mjs scripts/run-flowkit-deepkode-integration.sh \
  README.md docs/SECURITY.md
git commit -m "test(flowkit): add end-to-end integration harness and local runbook"
```

---

## Execution handoff

Execute in dependency order: FlowKit service/kernel surface → remote bridge → pinned definition/storage/client → Deepkode activity bridge → workflow service/API/driver → DSH activities → UI → end-to-end harness/gates.

Use a fresh implementer and independent reviewer for each task. Do not start Task 2 without Task 1 green; do not start Task 5's real activity wiring without Task 4; do not call the integration complete until Task 8 passes with restart, cancel, local-mode confirmation, and existing regressions. Each task records RED/GREEN evidence and exact hashes; no commit or deployment occurs until explicitly authorized.

---

## Task 8 execution record (2026-12-23)

The end-to-end harness (`dsh/rc3/integration-flowkit.mjs`) passed all six scenarios against a disposable PostgreSQL 16 container, the real Elixir sidecar (`apps/flowkit_exec/scripts/deepkode_service.exs`) and a real engine (local mode, mock loopback SSE provider), and `integration-local.mjs --phase all` still passes. Running it surfaced four production-contract gaps; each fix is minimal and preserves the security/local-mode rules:

1. **Branch task input was dropped (FlowKit, `recovery.ex`).** `branch_plan_opts`'s `input_builder` sent only `taskId/agent/entryEpoch/stepIndex`, losing the planned task's `input` (the goal), so `kernel.branch_task` activities could not see what to do. The builder now also forwards the planned task input. Spec §4 wording updated in effect ("planned task input plus taskId/agent/entryEpoch/stepIndex" is the actual wire shape).
2. **Orchestrator registration missing (FlowKit, `deepkode_handlers.ex`).** The `engineering` orchestration had no `kernel.orchestrator:engineering` registration, so the execute stage degraded to human and no run could ever complete. The registry now carries the Spec §4 registration (agents `coder`/`tester`, maxTasks 8, maxConcurrency 2, failFast false) with `maxConcurrency` pinned to **1 in local mode** (Spec §8) and a bounded branch retry policy (5 attempts, 2s→10s backoff) keyed off the registration, so parity fixtures without `retry` keep their one-attempt semantics.
3. **Retryability was lost at the bridge (FlowKit, `remote_activity.ex` + `service/handler.ex`).** A bridge transport failure (executor or Deepkode restart mid-activity) arrived as a plain error string and committed the branch as permanently failed, contradicting Spec §5 crash/restart behavior. `RemoteActivity` now returns a typed `ActivityError` that preserves the handler's declared retryability and marks transport failures retryable; branch retries keep the same occurrence/effect identity so Deepkode's `workflow_activity_state` replay resolves the same operation key without a duplicate session or file write. The handler-registry key set test gained `kernel.orchestrator:engineering` and the branch-task input-unwrapping assertions.
4. **Deepkode could not survive restarts (Deepkode, `deepkode-flowkit.js`, `flowkit-wire.mjs`, `flowkit-activities.js`, `deepkode-tasks.js`).** (a) `resumeActiveWorkflows` was never invoked, so a restarted engine left durable runs driverless — startup now resumes drivers with a bounded retry and starts the activity bridge first. (b) The driver marked a run `Failed` on the first executor outage; transient failures (ABORTED/UNAVAILABLE/untyped transport errors) now back off within a bounded window, and the idle budget covers the executor's lease-expiry window. (c) The vendored gRPC wire kept one HTTP/2 session; it now reopens after an executor restart and retries transport failures (typed gRPC statuses never retry). (d) Branch activities record a pending `workflow_activity_state` row (session id included) so `cancelWorkflow` aborts the mapped live DSH session and the local lease releases; task extraction reads branch outcomes while a plan is active and the interpreter's settled step results after the join.

Evidence: `dsh/rc3/integration-flowkit.mjs` exit 0 with PASS 1–6 + `ALL SCENARIOS PASSED`, zero leftover containers/socket dirs; `integration-local.mjs --phase all` exit 0; FlowKit gates `flowkit_lang` 18 / `flowkit_store` 47 (with the disposable TLS fixture) / `flowkit_exec` 125 (+4 excluded interop) — 0 failures, format/Credo/Dialyzer clean; Deepkode gates 71 node tests, `vite build`, `tsc --noEmit`, `git diff --check` clean.
