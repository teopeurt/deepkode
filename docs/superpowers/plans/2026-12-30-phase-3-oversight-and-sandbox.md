# Phase 3: Oversight and sandbox — approval gates, sandboxed changes, verified completion

## Goal

Give the agent a gated write path. A goal-directed **change flow** (`deepkode-implement`) drafts a proposal with read-only tools, requires the owner's approval bound to (actor, operation, scope, revision, expiry), applies the change only inside a per-run **sandbox copy** of the workspace, runs the project's tests there, repairs at most `maxRepairs` times (each repaired proposal needs fresh approval), and reports an honest outcome + verification. Denial, expiry, staleness, or an invalid binding means zero writes. A crash mid-apply reconciles the effect ledger before any retry.

## Exit criteria

1. An `implement` goal can start a `deepkode-implement` run; propose loop can list/search/read the workspace and submit one strict-JSON proposal (files ≤ 8, each ≤ 32 KiB, total ≤ 128 KiB, summary ≤ 2000; no writes, no shell).
2. A proposal reaches a durable `awaiting_approval` wait (`pendingRole: owner`, waitActions `approve`, `reject`). The Result tab shows the proposal (summary, files, scope digest, verification command) and approve/reject controls.
3. `POST /api/workflows/:runId/update` for `approve` requires `proposal_digest` (64-hex) equal to the current proposal digest (else 409 `APPROVAL_PROPOSAL_MISMATCH`); records a host approval row `{actor (server-derived owner identity), operationId, proposal_digest, scope_digest, revision, expiresAt}`; the durable transition carries `approve`.
4. `apply_change` refuses to write when: no approval transition, approval expired (`now > expiresAt`), proposal digest changed since approval, or scope mismatch — run fails with an explicit reason and the project workspace digest is unchanged. `reject` fails with "Proposal rejected by the owner." and zero writes.
5. Approved apply writes only inside the sandbox (`<stateDir>/sandbox/<runId>/`), records an effect ledger row (`<runId>:host.effect:<proposalDigest>`) as `intent` before writing and `done` after; re-entry with `done` skips re-apply; re-entry with `intent` reconciles sandbox hashes against the planned post-state and never double-applies.
6. `verify_change` runs the host-fixed verification command (`node --test`, argv no shell, cwd sandbox, timeout, bounded output) and stores `{passed, exitCode, tail, sandboxDigest}`. Passing → `done` with outcome `succeeded` + `verified` set; failing → `repair_change` (≤ 2), whose revised proposal goes back to `awaiting_approval` (fresh approval); repairs exhausted → `failed` with the test-failure reason. A failing verify can never produce a succeeded outcome (false success rejected).
7. Scripted-provider integration (`integration-implement.mjs`, real executor, disposable PG16) proves: approve happy path (sandbox changes applied, tests pass, verified, project workspace digest unchanged); reject → zero writes; stale/changed approval refused; expired approval refused; unknown-effect reconciliation across restart without double apply; failing tests → repair → fresh approval → pass; repairs exhausted → failed. Plus opt-in `FLOWKIT_IMPLEMENT_LIVE=1` hook (default off).

## New definition `deepkode-implement`

Stages: `propose` (entry system `propose_change` + rule `routeProposeChange`; actions `continue`→propose, `propose`→awaiting_approval, `ask`→awaiting_owner, `fail`→failed), `awaiting_owner` (owner wait: `clarify`→propose, `stop`→failed), `awaiting_approval` (owner wait, no entry: `approve`→apply, `reject`→failed), `apply` (entry system `apply_change` + rule `routeApplyChange`; `applied`→verify, `fail`→failed), `verify` (entry system `verify_change` + rule `routeVerifyChange`; `pass`→done, `repair`→repair, `fail`→failed), `repair` (entry system `repair_change` + rule `routeRepairChange`; `repaired`→awaiting_approval, `give_up`→failed), finals `done`/`failed`.

Templates (`flowkit-implement-template.js`): `DEFAULT_IMPLEMENT_ACTIVITIES` — `propose_change` (prompt/model/taskType/maxTurns/timeoutMs/maxProposalBytes defaults), `repair_change` (prompt/model/maxTurns/timeoutMs/maxRepairs default 2), host specs `verify` `{command: 'node --test', timeoutMs: 60000, outputBytes: 8000}`, `approval` `{timeoutSeconds: 600}`; `DEFAULT_IMPLEMENT_RULES` (`routeProposeChange`, `routeApplyChange`, `routeVerifyChange`, `routeRepairChange`); `normalizeImplementTemplate`, `validateImplementTemplate`, `compileImplementDefinition`, `resolveRunImplementTemplate` (storage id `deepkode-implement`).

Proposal schema (strict): `{ summary (1..2000), files: [{ path (relative ≤ 300), kind: 'write'|'create'|'delete', content? (≤ 32768 chars) }] (1..8, total ≤ 131072), verifyHint? (ignored) }` — unknown keys rejected; `delete` carries no content; `write`/`create` require content. Canonical digest: sha256 of JSON with sorted keys `{files (sorted by path), summary}`; scope digest: sha256 of sorted file paths. Validation returns `{summary, files, digest, scopeDigest, totalBytes}`.

Activity outputs (commit shape like other steps): `{propose:{decision:'tool'|'propose'|'ask'|'fail', observation?, proposal?, question?, reason?}}`, `{apply:{status:'applied'|'refused', reason?, files:[{path, kind, sha256}]}}`, `{verify:{passed, exitCode, tail, sandboxDigest, repairCount}}`, `{repair:{decision:'repaired'|'give_up', proposal?, reason?}}`.

## Sandbox + effect ledger

- Sandbox root: `<stateDir>/sandbox/<runId>/` (stateDir default `dsh/rc3/.state`, configurable). Copy the project workspace (bounded: ≤ 200 files, ≤ 5 MiB, skip `.git`, `node_modules`, `.state`, `sandbox`; reject symlinks) into the sandbox on first apply; all proposal paths validated relative, no `..`, resolved inside sandbox; delete removes only sandbox entries.
- Effect ledger rows in host `workflow_activity_state`: `<runId>:host.effect:<proposalDigest>` = `{status:'intent', at, files:[{path, kind, contentSha256}]}` then `{status:'done', at, result:[{path, sha256}]}`. Manifest rows for reconciliation: per-file post-hashes allow checking sandbox state deterministically.
- Apply re-entry: `done` → reuse recorded result; `intent` → hash sandbox files vs expected post-hashes: all match → mark `done`; none match → re-apply; partial → deterministic re-apply of remaining (idempotent writes).
- Verification runs `spawn(commandArgs, { cwd: sandbox, env: minimal, timeout })` — argv only, no shell; output tail bounded to `outputBytes`. Passing requires exitCode 0. `repairCount` = prior `repair_change` rows; `repair` action only while `repairCount < maxRepairs`.
- Project workspace is never written in this phase (sandbox only); asserted by digest.

## Approval binding (host side)

- `updateWorkflow` for stage `awaiting_approval` (implement runs): `approve` requires `proposalDigest` (64-hex) matching the current `propose_change` proposal row digest; otherwise 409 `APPROVAL_PROPOSAL_MISMATCH` (nothing forwarded). On accept: record host approval row `<runId>:host.approval:<expectedRevision>` = `{actor, operationId, proposalDigest, scopeDigest, revision, expiresAt}` (actor = server-derived owner identity from the authenticated Update path; expiry = now + template approvalTimeoutSeconds) BEFORE forwarding, clear on RPC failure; `reject` records `{action:'reject'}` only.
- `apply_change` reads the durable `approve` transition (latest human action approve, actorId) + the host approval row for its revision: checks expiry, digest equality against the proposal row being applied, scope equality; any mismatch → `{status:'refused', reason}` (typed: `APPROVAL_MISSING`, `APPROVAL_EXPIRED`, `APPROVAL_STALE` (digest changed), `APPROVAL_SCOPE_MISMATCH`).
- API route `POST /api/workflows/:runId/update` allowlist gains `proposal_digest`; route `POST /api/projects/:pid/changes { text, confirm_local? }` classifies (reuse goal-intent) then starts `startImplementation` for `implement` intent (202 `{card_id, run_id}`), otherwise 409 `GOAL_NOT_IMPLEMENTABLE` / `GOAL_INTENT_UNSURE` style typed errors (lane picks exact names; document them).

## Outcome + result generality

- `goalOutcome`: implement runs — `awaiting_approval`/`awaiting_owner` → `needs_input` with reason ("Approval required for the proposed change." / question); `done` after verified apply → `succeeded` with `verified` set (tests); `failed` via reject → `unsuccessful` reason "Proposal rejected by the owner."; refused apply → `unsuccessful` + binding reason; repairs exhausted → `unsuccessful` + test failure summary; never `succeeded` without a passing verify row.
- `workflowResult`: `proposal` {status, summary, digest, scopeDigest, files:[{path,kind}], totalBytes, verifyCommand, approvalExpiresAt?} (latest proposal row + approval row for display); `verification` {passed, exitCode, repairCount, tail}; steps for propose/apply/verify/repair rows.
- Web: `workflowApprovalModel(detail)` pure helper → `{active, pending, proposal, verification, actions}`; Result pane renders proposal card (summary, file list with kind, scope digest short, verify command, expiry hint), Approve/Reject buttons posting `{action, proposal_digest? (approve only), note?, operationId, expectedRevision, waitId, confirm_local: true}`, and the verification block (passed/failed, exit code, repairs, tail). `buildWorkflowReplyRequest` includes `proposal_digest` only when provided; `client.ts` `updateWorkflow` accepts it.

## Tasks

- **P3-1** Template + definition + proposal validation (pure, tested).
- **P3-2** `flowkit-implement.js` activities: propose loop (readonly tools via existing readonly allowlist/policy), propose validation + commit; repair step; apply step (approval binding checks, sandbox copy/write, manifest, ledger, reconciliation); verify step (spawn node --test, parse exit, store); rules; exports reused by tests.
- **P3-3** Host wiring: `startImplementation({project, goal, confirmLocal})` in `deepkode-flowkit.js` (implement template pinning, handler merge), `updateWorkflow` approval validation + approval row, API `POST /api/projects/:pid/changes`, update route allowlist + `proposal_digest`, `deepkode-rc3.mjs` staging entries.
- **P3-4** Outcome/result mappings (`flowkit-outcome.mjs`, `flowkit-result.mjs`) + unit tests (`flowkit-outcome.test.mjs`, `flowkit-workflow-detail.test.mjs`).
- **P3-5** Web: `workflowApprovalModel`, Result pane proposal/approval/verification UI, client builders, tests (`workflow-detail.test.mjs`, `workflow-reply.test.mjs`, `workflow-approval.test.mjs`).
- **P3-6** Integration `dsh/rc3/integration-implement.mjs` (own disposable PG16 + real executor + scripted provider; scenarios above; opt-in live hook) + `dsh/rc3/workflows` fixture bits as needed.
- **P3-7** Parent verification: suites, build, both existing integrations + new one, launcher restart, live browser check (propose → approve → verify → result; reject path via fixture); Result section receipts.

## Decisions defaulted

- New `deepkode-implement` definition, engineering template untouched.
- Sandbox-only application (no write-back to the real project dir this phase); applying the sandbox result to the project needs a separate owner action (later).
- Approval binding is enforced host-side from the authenticated Update path; the durable transition keeps action + actor; the binding facts live in the host approval row (no new FlowKit proto fields this phase).
- Repaired proposals always require fresh approval (a changed proposal after approval is stale by definition).
- Verification command is host-fixed from the template (`node --test`), argv only, no shell.
- `POST /api/projects/:pid/changes` is a new route (goals route unchanged).

## Non-goals

No write-back to the original workspace; no generic shell tool; no model-chosen verification commands; no MCP/A2A; no multi-tenant sandbox quotas; no long-term memory.

## Risks

Model proposal quality → scripted provider is the gate; live run is a demo. Sandbox escapes → path validation + symlink rejection + bounded copy; integration asserts project digest unchanged. Expiry timing in tests → inject clock (`now` function option) in activity options; integration uses small timeoutSeconds.

## Result (2026-12-30)

All tasks P3-1 … P3-7 delivered (working trees uncommitted: Deepkode `dsh` + `web`, FlowKit `deepkode_handlers.ex` rule registrations).

### Deliverables

- `flowkit-implement-template.js` + `workflows/deepkode-implement.flow.json`: `propose` / `awaiting_owner` / `awaiting_approval` / `apply` / `verify` / `repair` / finals; strict proposal validation (summary ≤2000, files 1–8, ≤32 KiB each, ≤128 KiB total, `write|create|delete`, relative paths, unknown keys rejected), canonical proposal digest + scope digest, host specs `verify {command:'node --test', timeoutMs, outputBytes}` and `approval {timeoutSeconds: 600}`.
- `flowkit-implement.js`: `propose_change` (readonly tool loop, strict reply + one corrective re-ask), `repair_change` (maxRepairs 2, repaired proposals return to `awaiting_approval` for fresh approval), `apply_change` (approval binding: `APPROVAL_MISSING | EXPIRED | STALE | SCOPE_MISMATCH`; sandbox copy under `<stateDir>/sandbox/<runId>/`; effect ledger `<runId>:host.effect:<digest>` `intent`→`done` with sha256 manifests; `done` re-entry skips, `intent` re-entry reconciles without double apply), `verify_change` (argv-only `spawn`, `shell:false`, bounded tail, `{passed, exitCode, tail, repairCount, sandboxDigest}`), rules `routeProposeChange` / `routeApplyChange` / `routeVerifyChange` / `routeRepairChange`.
- Host: `startImplementation({project, goal, title?, confirmLocal})`; `updateWorkflow` implement-only approval binding — `approve` requires 64-hex `proposal_digest` equal to the current proposal row (else 409 `APPROVAL_PROPOSAL_MISMATCH` before the RPC); host row `<runId>:host.approval:<revision>` `{actor:'owner', operationId, proposalDigest, scopeDigest, revision, expiresAt}` recorded pre-RPC, cleared on RPC failure; `POST /api/projects/:pid/changes {text, confirm_local?}` (implement → 202, investigate → 409 `GOAL_NOT_IMPLEMENTABLE`, question/unclear → 200, typed 503s); update route allowlist gains `proposal_digest`; `stateDir` defaults from `dirname(DEEPKODE_DB)`.
- Outcome/result: `awaiting_approval` → `needs_input` "Approval required for the proposed change."; reject → `unsuccessful` "Proposal rejected by the owner."; refused apply → `unsuccessful` with binding reason; repairs exhausted → `unsuccessful` with test tail; `done` → `succeeded` only with a passing verify row, `verified:'recorded'`, else "Verification is missing…". `result.proposal {status, summary, digest, scopeDigest, files, totalBytes, verifyCommand, approvalExpiresAt?}` + `result.verification {passed, exitCode, repairCount, tail}`; steps for propose/apply/verify/repair.
- Web: `workflowApprovalModel(detail)`, proposal card (summary, files, short scope digest, verify command, 10-minute validity hint), Approve/Reject with `proposal_digest` only on approve, inline typed errors incl. `APPROVAL_PROPOSAL_MISMATCH`, verification block (passed/failed, exit code, repair count, tail); existing investigate reply UI unchanged.
- `dsh/rc3/integration-implement.mjs`: disposable PG16 + real executor + scripted provider, S1–S8 + opt-in `FLOWKIT_IMPLEMENT_LIVE=1` hook.

### Verification receipts (parent-run)

- Deepkode backend `node --test dsh/test/*.test.mjs`: **252 tests, 252 pass, 0 fail**; web `node --test src/__tests__/*.test.mjs`: **104 pass / 0 fail**; Vite build OK; filtered tsc clean on touched files; `git diff --check` clean.
- FlowKit: `mix format --check-formatted` OK; `mix credo` 1048 mods/funs, **no issues**; full ExUnit **154 tests, 0 failures, 4 excluded (interop)** (registry exact-set test includes the four new rules).
- `integration-implement.mjs`: **ALL S1–S8 PASSED, twice** — S1 happy path (succeeded, verified recorded, verify exit 0, project digest unchanged, sandbox applied); S2 reject → "Proposal rejected by the owner.", no apply/sandbox/effect; S3 wrong digest → 409 `APPROVAL_PROPOSAL_MISMATCH`, run stays Waiting; S4 stored `approval.timeoutSeconds=1` + executor pause 1.5 s → apply refused `APPROVAL_EXPIRED`, zero writes; S5a seeded `intent` + partial sandbox → reconciled, non-matching file rewritten, effect done; S5b seeded `done` + sentinel edit → rewriting skipped (no double apply); S6 verify fail → repair → new propose row → old digest 409 → new digest → pass, repairCount 1; S7 maxRepairs=1 always-bad → failed with "Tests failed after 1 repair attempt(s): …"; S8 `/changes` routes. Cleanup verified (PG container + temp/runtime dirs absent).
- `integration-investigate.mjs`: **ALL S1–S5 PASSED** (S3a now asserts the bounded corrective re-ask = 2 calls); `integration-flowkit.mjs`: **14 / 14 PASSED**.
- Launcher restarted detached on the Phase 3 tree (pid 3607663): app 200, Inspector 302, sidecar ready; `POST /api/projects/p-my35x2b1/changes` live behind auth (401 unauth).

### Live browser check (real model, WFFIX fixture)

Authenticated `POST /api/projects/p-my35x2b1/changes` → 202 `{intent:'implement', card_id:'c-mybbng2u-df21', run_id:'wf-c6c1fec9-…'}`. Live propose: 3 steps (search → read → propose) → `Waiting / awaiting_approval`, outcome needs_input "Approval required for the proposed change.", waitActions `[approve, reject]`; proposal "Add a JSDoc comment above resolveWorkingDirectory…" digest `7767d90e…`, scope `7928d445…`, files `[workspace.js write]`, verify `node --test`, 491 bytes. Result pane rendered the Proposed change card + validity hint + note textarea + Approve/Reject. Clicked **Approve** in the UI → **Completed / done / succeeded**, `verified:'recorded'`, "Change applied and tests passed.", verification `{passed:true, exitCode:0, repairCount:0}` with test tail; steps show `apply_change` "Applied 1 file in sandbox: workspace.js" and `verify_change` passed. Project workspace digest unchanged (`c04803562068d591` before and after); sandbox file at `dsh/rc3/.state/sandbox/<runId>/workspace.js` carries the JSDoc; host rows `host.approval:13` (actor `owner`, operationId, digest) and `host.effect:7767d90e…` `status:'done'`.

### Fixes made while closing P3-6 (found by provider/integration, fixed by parent)

- FlowKit `deepkode_handlers.ex`: registered `routeProposeChange`, `routeApplyChange`, `routeVerifyChange`, `routeRepairChange` (+ registry exact-set test) — the missing rules parked the run as a human wait.
- Sandbox state: `stateDir` default derived from `dirname(DEEPKODE_DB)` so the sandbox + effect ledger live beside the durable DB instead of the staged runtime copy; integration harness sandbox discovery follows it.
- Approval binding inside the Update pump: `scanApprovalBinding` binds the **newest host approval row** when the snapshot's approve transition is absent (first approval) or older (fresh approval after repair); digest/scope/expiry checks unchanged; new unit test for the pump window.
- `integration-investigate.mjs` S3a asserts 2 model calls (Phase-2 corrective re-ask).

### Non-goals carried forward

Sandbox-only application (writing the verified sandbox result back to the real workspace needs a separate owner action later); engine-level dialyzer not rerun after data-only registry additions (clean in Phase 2).
