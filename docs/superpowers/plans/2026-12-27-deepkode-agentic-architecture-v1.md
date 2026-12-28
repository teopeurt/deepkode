# Deepkode Agentic Architecture v1 — programme and first checkpoint

Draft for decision · 2026-12-27 · Deepkode `73c7e61` / FlowKit `645aa8f` · local pilot only. No implementation or release authorised.

## Goal and demonstration

Give Deepkode a goal, not a prepared engineering task. Example: “Investigate why checkout totals disagree with the invoice. Explain the cause; don't change anything.” Use an isolated synthetic project with a stale project note, a current rule and conflicting evidence. Do not prescribe file names or a fixed sequence of tool calls in the request. The system must choose an investigation, retrieve scoped knowledge, check actual evidence, revise its hypothesis, explain the discrepancy with source references and leave the workspace unchanged. Change the fixture and require the answer to change. Remove decisive evidence and require uncertainty or a question, not a confident conclusion.

This is the first demonstration, not the full product. The next demonstration extends the same goal: ask for a fix, review the proposed change, approve or deny, execute, test, repair a failed check, independently verify and retain the accepted lesson for another session.

## Ownership and constraints

- Deepkode RC3/DSH: goal intake, agent identity, model routing, skill and capability registry, context retrieval, policy, evidence validation and delivery. A coordinator is a role, initially not a separate service.
- FlowKit: portable, deterministic definitions and legal transitions. FlowKit-Executor: authoritative durable activity scheduling, branch joins, timers, waits and recovery. No provider logic inside transitions or second scheduler in Deepkode. Inspector remains optional and read-only.
- React/Vite: conversation, board, result, intervention and audit views. Existing engineering workflow and ordinary DSH remain available. No silent migration of active runs. Use a server-side pilot flag off by default, isolated state, disposable PostgreSQL 16, no live project or external action. Preserve local-mode restrictions.
- Extend the existing [executor integration](2026-12-23-flowkit-elixir-integration.md) and [canvas](2026-12-24-generic-flowkit-workflow-canvas.md). A prompt-only extension cannot add authority, memory or verification; a replacement framework would duplicate durability before the actual integration limits are known.

## First checkpoint — prove the execution boundary

Observed: ordinary task knowledge assembly `dsh/rc3/deepkode-tasks.js:139` is separate from `runWorkflowAgent` at :290. `flowkit-client.mjs:32–83` exposes start/work/tick/status/cancel/events; same-run human response delivery is not established by that surface. The current workflow planner is text-only. `deepkode-flowkit.js:453` waits on Work. A background HTTP response is not proof of independently resumable decisions.

Proposed contracts: a Goal carries project, intent, constraints, expected result and success criteria. A Decision selects one of retrieve, observe, clarify, delegate, propose action, verify, deliver or stop. An Observation references a run-owned tool receipt, source revision and bounded evidence. A Result carries goal outcome, answer, evidence references, verification and unresolved issues. Pin agent, template, model route and policy versions; always recheck current authority before dispatch. Model text cannot manufacture receipts or approvals.

- [ ] **A — Runtime owner.** Trace `dsh/rc3/flowkit-client.mjs`, `flowkit-activity-bridge.js`, `deepkode-flowkit.js`, FlowKit `proto/flowkit_executor.proto` and `apps/flowkit_exec/lib/flowkit_exec/service/handler.ex`. Map one decision to a durable occurrence. Identify how to resume a specific wait and how stale/duplicate replies are rejected. Record supported versus missing primitives, not just SDK names.
- [ ] **B — Integration owner, after A.** In `dsh/rc3/integration-flowkit.mjs` and `dsh/test/flowkit-dsh-activities.test.mjs`, add focused failing controls before the smallest isolated probe. Use a scripted provider and real executor. Persist an observation, restart the host, select a different next action based on the observation, suspend for clarification and resume the same run once. Replay a reply, submit a wrong-run reply, cancel while waiting and exhaust a bounded step budget. Prove no duplicate effect, no lost wait and an explicit stop reason. A scripted provider proves plumbing, not reasoning quality.
- [ ] **C — Independent reviewer, after B.** Read back run IDs, decision sequence, wait identity, activity attempts, receipts and terminal outcomes. Confirm the pre-existing engineering path still runs. If a necessary operation is missing, stop at the failing boundary and propose a narrow executor/client change with compatibility tests. Do not emulate a durable wait with an in-memory promise or a new run. Only proceed to the pilot once the boundary is demonstrated and the pilot scope approved.

Planned commands from Deepkode root, not run as part of this draft: `mise exec -- node --test dsh/test/flowkit-*.test.mjs`; `mise exec -- node dsh/rc3/integration-flowkit.mjs` with isolated fixture prerequisites; `(cd web && mise exec -- node --test src/__tests__/*.test.mjs)`; `mise exec -- pnpm --dir web exec vite build`. Existing green suites alone do not satisfy B. Stop on fixture isolation failure. Record actual failing and passing controls separately.

## Roadmap after the checkpoint — scope retained, not yet implementation-ready

| Order | Owner and dependency | Deliverable and exit evidence |
|---|---|---|
| 1 | Application + UI, after C | Separate engine status, goal outcome and verification. Render answers, Markdown, structured data, file evidence and explicit reasons. Test historical Completed/failed, missing evidence and ordinary cards. Validate provider/model routing at the actual request boundary and stage-specific action legality. |
| 2 | Agent runtime, after 1 | Implement the read-only demonstration with natural-language intake, project memory, policy-filtered tools, controlled discovery, budgets and source-backed results. Test with an authorised model on varied fixtures, including conflicting notes, malicious retrieved instructions, inaccessible data and cross-project isolation. Compare evidence to ground truth; capture latency, cost and calls when available. |
| 3 | Oversight + sandbox, after 2 | Implement the follow-up demonstration. Bind approval to actor, operation, scope, revision and expiry. Reject stale or changed proposals. Reconcile unknown effects before retry. Verify denial causes zero writes, restart preserves approval state, failing tests trigger bounded repair and false success is rejected. |
| 4 | Memory + coordination, after 3 | Project-scoped working, episodic, semantic and procedural memory; provenance, review, correction, expiry and deletion. Delegate to capability-limited specialists with dependency handoffs and a shared budget. A fresh session recalls a reviewed lesson, ignores a revoked one and cannot read another project's memory. |
| 5 | Integrations, after native contracts | Validate current MCP tool discovery, AG-UI event streaming and A2A delegation with independent peers before choosing adapters. Test scope denial, disconnect/replay, cancellation and result correlation. Add authenticated event intake with deduplication. No protocol inferred from a settings tab. |
| 6 | Operations, after 1–5 | Externalise required host state, prove independent workers can recover the same goal without duplicate effects, test isolation and rollback. Gate release on regression, cost, latency, quality and recovery results. Keep self-hosted single-node operation. |

## Self-review and decision boundary

The main risk is building a prettier scripted pipeline. Counter it with changed inputs, a withheld-evidence case, actual model decisions and independent receipt checks. Block release on an unauthorised operation, cross-project leak, duplicate side effect or unsupported success claim. Disable new pilot starts for rollback; preserve pinned runs and reconcile outstanding work rather than deleting state. Pilot quality thresholds, provider choice, protocol versions and production topology remain decisions for their respective gates. Approval requested now: checkpoint A–C only, not a rewrite, production rollout, merge or blanket tool access.
