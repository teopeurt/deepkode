# Deepkode Local Directory Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a single owner run Deepkode on their computer and edit an approved ordinary folder from a card task, without enabling shell or exposing Deepkode’s own files.

**Architecture:** Reuse the RC3 gateway. Gate local mode behind explicit server configuration and a verified workspace policy; mount narrowly scoped file tools per card session. The gateway owns task leases, change evidence, session history, and project notes.

**Tech Stack:** mise, Node 24.22.3, pnpm 12.9.0, DSH 0.3.0-rc.3, React/Vite, Node test runner, existing SQLite and JSONL stores.

**Spec:** [Approved local directory design](../specs/2026-12-21-local-directory-mode-design.md).

**Status:** implementation plan for review; no code execution or deployment authorized. The checkout already has mise and UI work in progress. Preserve that baseline; record the exact revision and approved diffs for an isolated worktree. Do not mix unrelated edits into task commits.

## Global Constraints

- Off by default; local mode uses the existing owner-authenticated loopback gateway only. Never enable it on the Tailscale service. No shell, worktree automation, project-controlled subprocess, generic program runner, subagents, new service, worker threads, Nix, container or VM in v1.
- Operate on disposable fixtures, not real project folders or credentials, during validation. No public deployment, remote inference tests, migration, push or release.
- Existing history remains in JSONL and notes in SQLite. Protect source, runtime, credential and state paths including overrides. A workspace is not an OS sandbox, and disabling local mode does not undo edits.
- Do not weaken the protected-file guarantee to pass a test. Canonicalization plus a second string check is not sufficient to establish safety under path replacement. If the file adapter or target platform cannot prove the required behavior in Task 1, keep file tools disabled and report a no-go before enabling later stages. Linux first; macOS requires separate evidence.

## Fixed contract and file map

| Contract / file | Responsibility |
|---|---|
| `dsh/rc3/local-workspace-policy.js` (new), `dsh/test/local-workspace-policy.test.mjs` (new) | Canonical roots, protected paths, workspace identity and supported file adapter |
| `dsh/rc3/deepkode-rc3.mjs`, `dsh/rc3/deepkode-auth.js`, `dsh/rc3/deepkode-api.js` | Mode configuration, authenticated direct-loopback admission, project and task routes |
| `dsh/rc3/local-file-tools.js`, `dsh/rc3/local-run-state.js` (new), `dsh/rc3/deepkode-tasks.js` | Per-card tools, write lease lifecycle and file changes |
| `dsh/rc3/deepkode-kb.js` | Text-only, explicitly routed memory capture |
| `web/src/api/client.ts`, `web/src/store/projection.ts`, `web/src/components/modals/NewTaskModal.tsx`, `web/src/views/TaskDetailDrawer.tsx`, `web/src/views/KanbanView.tsx`, `web/src/views/SessionDetailView.tsx` | Owner confirmation and evidence display |
| `dsh/rc3/integration-local.mjs`, `dsh/rc3/test/local-integration-fixture.mjs` (new), `README.md`, `docs/SECURITY.md` | Disposable end-to-end harness and owner quickstart |

- Config: `DEEPKODE_LOCAL_MODE=1` opts in; unset or `0` keeps existing mode; reject other values. `DEEPKODE_FS_ROOTS` must be explicitly present and nonempty in local mode, using the existing platform path delimiter. Optional `DEEPKODE_LOCAL_DISTILL_PROVIDER` and `DEEPKODE_LOCAL_DISTILL_MODEL` must be set together; unset means rule-based capture only.
- `createLocalWorkspacePolicy({ roots, protectedPaths })` produces `assertWorkspace(path): string` (canonical path) and a scoped file adapter. Adapter signature: `openWorkspace(canonicalPath) → { readText(relativePath), writeText(relativePath, text), close() }`, async operations; reject after close; construct only on platforms that passed the gate. Reject absolute paths, traversal, links, nonregular files, and invalid or oversized UTF-8 input; bound each file to 1 MiB. Treat missing protected paths conservatively by protecting their existing canonical parent where a dedicated state directory is intended.
- Authenticated `GET /api/local-mode` returns `{ enabled: boolean }`; local-only errors retain `{ error, code }`. Use `LOCAL_WORKSPACE_REJECTED` (403), `LOCAL_WORKSPACE_BUSY` (409), `LOCAL_CONFIRMATION_REQUIRED` (409), `LOCAL_OPERATION_UNAVAILABLE` (409). Confirm by adding `confirm_local: true` to eligible existing card-create, new-execution and task-comment requests that can write. Old clients without confirmation cannot run file tools. In local mode disable fork and calibrate for write runs in v1; chat remains chat-only. No API accepts a raw working directory as authority for a local write run.
- Add `local_workspace?: { path: string, changes: { path: string, kind: 'created' | 'modified', diff?: string }[], truncated: boolean }` to task detail and normal task updates using existing projection/event paths. Paths inside `changes` are workspace-relative. Record only successful tool writes. The evidence view is a bounded before/after text diff from files the tool changed, not a raw `git diff` that might invoke project-configured helpers or include unrelated edits. Display only changed paths for non-Git directories. Persist evidence through a versioned Deepkode session event if the RC3 event API supports it; otherwise use a small separate table keyed by session ID without changing existing rows. Decide the mechanism at Task 3’s preflight and record the choice before coding; the wire contract does not change.

## Review focus

- A visible toggle is not an access boundary. Verify gateway admission for HTTP and WebSocket and workspace enforcement in the server and tools.
- Existing automatic acceptance invokes `exec` and can auto-merge. Local mode must not mount or reach it. Audit task/status, checkout, worktree, approvals, calibration, resume, and any Git helper paths for project-controlled commands or implicit writes. Disable unsafe operations for local mode instead of reusing them silently. Report the exact list of disabled endpoints in review.
- Only one eligible writer per canonical workspace, including follow-ups; cancellation only releases when no more tool writes can run. Memory agents never inherit task tools.

### Task 1: Prove and implement workspace confinement

**Files:** Create `dsh/rc3/local-workspace-policy.js` and `dsh/test/local-workspace-policy.test.mjs`. Scope any backend-specific helper to these files or propose it during preflight if necessary. No gateway changes.

**Interfaces:** Produces the policy and scoped adapter declared above. Consumes only owner-provided roots, protected paths and disposable fixture directories.

- [ ] **Write the failing fixture tests.** One positive control writes `notes.txt` into an external workspace. Compare protected fixture bytes before and after each negative attempt. Test direct and nested protected paths, ancestors, external sibling paths, symlink aliases for read and write, missing target via a linked parent, multi-link regular files, nonregular files, traversal/absolute input, and path replacement at a deterministic barrier between initial validation and I/O. Exercise the same prototypes on both existing-file edits and new-file creation.
- [ ] **Run RED.** `mise exec -- node --test dsh/test/local-workspace-policy.test.mjs`; missing policy or demonstrably unsafe fixture path is expected. Capture its output.
- [ ] **Evaluate the actual adapter before enabling it.** Read the pinned DSH tool/filesystem source. If it cannot enforce the contract, test a confined adapter separately. Require a defensible decision for file identity, no-follow handling and parent-directory replacement through the actual I/O boundary, not a check followed by reopening a pathname. Do not claim protection against an external filesystem mutation the implementation cannot handle. If Linux cannot pass this gate without a dependency or scope decision, stop and bring back the evidence; do not activate write tools.
- [ ] **Run GREEN and review.** Re-run the same command with the positive control and all negative fixtures passing. Record platform and guarantees. Commit only the policy/test changes after execution is authorized.

### Task 2: Gate local mode at the RC3 gateway

**Files:** Modify `dsh/rc3/deepkode-rc3.mjs`, `dsh/rc3/deepkode-auth.js`, `dsh/rc3/deepkode-api.js`; create `dsh/rc3/integration-local.mjs` and `dsh/rc3/test/local-integration-fixture.mjs`.

**Interfaces:** Consumes Task 1 policy. Produces authenticated mode capability, strict project registration, and an isolated fixture launcher with synthetic owner auth and state in a temp directory.

- [ ] **Write RED integration cases.** Boot with unset flag, invalid flag, empty roots, unsafe root, and valid external root. Check `GET /api/local-mode` with and without a valid cookie; check direct-loopback vs external Host/Origin and forwarded HTTP headers and repeat for WebSocket upgrades. Check `POST /api/projects` for an external folder, alias, enclosing/protected folder and overlapping project. For a registered project that later moves, check that its stale path cannot authorize operations. A true loopback client remains a positive control.
- [ ] **Run RED.** `mise exec -- node dsh/rc3/integration-local.mjs --phase gateway`; missing capability or missing denials should fail. The fixture accepts `--phase gateway|tasks|memory|all` (default `all`) and uses the existing RC3 authenticated harness pattern.
- [ ] **Wire the minimum.** Validate config before mounting, inject policy into RC3 modules and include the new modules in runtime staging. For local mode use direct loopback socket + exact local Host validation + same-origin checks, deny proxy forwarding headers and remote hosts for HTTP and WS. Do not assert this detects an arbitrary local relay impersonating a direct client; operator must not proxy this mode. Keep the existing binding/behavior when disabled. In local mode leave automatic acceptance and worktree routes unmounted and reject unsafe project checkout or other commands identified in the route audit. Keep the authenticated capability response metadata-only.
- [ ] **Run GREEN and regressions.** Run the same phase, then `mise exec -- node --test dsh/test/auth.test.mjs`. Verify test processes and temp state are cleaned; commit only this lane after authorization.

### Task 3: Mount card-only file tools, enforce leases, and report edits

**Files:** Create `dsh/rc3/local-file-tools.js`, `dsh/rc3/local-run-state.js`; modify `dsh/rc3/deepkode-tasks.js`, `dsh/rc3/deepkode-rc3.mjs`, `dsh/rc3/deepkode-api.js`, `dsh/rc3/integration-local.mjs` and fixture.

**Interfaces:** Consumes policy + gateway; produces `local_workspace` and `confirm_local` behavior from the fixed contract. Model-visible tools: `read_workspace_text({ path })` and `write_workspace_text({ path, text })`; paths are workspace-relative. No delete, general shell, patch interpreter or process tool. Stage 1 Git detection may use a `.git` marker only for choosing text-diff presentation; never run a repo command to produce evidence.

- [ ] **Write RED fixture cases.** Simulate a provider calling write on a known file (`before\n` to `after\n`) in both a Git fixture and a plain directory. Assert confirmation required, exact registered cwd, no preset/worktree/shell tools, correct changed paths and bounded diff, unchanged sibling and protected bytes, and replayed evidence after restart. Keep one fixture turn/tool pending; verify another card or follow-up gets 409 until cancellation has drained or the original task is idle. Check alternate create/resume/comment/status entry points and verify a deliberately configured acceptance command never executes (with a disposable marker predicate). Exercise tool omission on ordinary chat and required failure if the attachment cannot be proved.
- [ ] **Run RED.** `mise exec -- node dsh/rc3/integration-local.mjs --phase tasks`; no tool call succeeds on the baseline, and expected gating/evidence assertions fail.
- [ ] **Wire the minimum.** Use DSH’s scoped `ctx.tools.register` only from eligible agent setup; inspect the effective registry to prove nothing beyond the two file tools is callable. Prefer no inherited tool registration over trusting a best-effort deny list. Acquire the workspace lease before creating or commenting/starting an eligible session; compare session identity on completion and revalidate policy on resume and before each I/O. Hold until active I/O has drained and the agent can no longer write. Make release idempotent and roll back failed startup bookkeeping. Store bounded tool-authored evidence, not model text: retain at most 100 unique paths, 16 KiB diff per file and 64 KiB total evidence; mark truncation. Preserve the existing chat UI and disabled-mode task behavior.
- [ ] **Run GREEN.** Run the same phase and `mise exec -- node dsh/rc3/integration-rc3.mjs`. Review the complete host-command path audit before accepting. Commit only this lane after authorization.

### Task 4: Preserve project memory without granting workspace tools

**Files:** Modify `dsh/rc3/deepkode-kb.js`, composition config, `dsh/rc3/integration-local.mjs` and fixture.

**Interfaces:** Consumes local-mode configuration and uses the existing project note/session stores. Explicit distill route is a separate `{provider, model}` pair, never the active task’s implicit route.

- [ ] **Write RED memory cases.** Seed notes in two disposable projects and verify task prompt retrieval stays scoped. Complete a card, restart, and verify persisted notes and JSONL history. Disable model distillation by leaving config unset and assert zero distillation model requests. Configure a separate simulated route and assert only that route is used with no tools. Refuse an unavailable route or simulated tool-scope setup failure; assert no inference fallback to DeepSeek or another route and keep rule capture available.
- [ ] **Run RED.** `mise exec -- node dsh/rc3/integration-local.mjs --phase memory`; current hard-coded or unguarded behavior must not be accepted as passing.
- [ ] **Implement a single local-mode route resolver and text-only scope check.** Apply it to automatic and manual distillation. Verify tool-free registration before queuing the first prompt; skip with a sanitized reason if that cannot be established. In local mode do not use a task workspace as the distiller cwd. Leave nonlocal memory behavior and storage compatibility intact.
- [ ] **Run GREEN.** Run memory phase and full RC3 integration; inspect mock counters and both fixture projects’ note results. Commit only this lane after authorization.

### Task 5: Owner UX, quickstart and full verification

**Files:** Modify `web/src/api/client.ts`, `web/src/store/projection.ts`, `web/src/components/modals/NewTaskModal.tsx`, `web/src/views/TaskDetailDrawer.tsx`, `web/src/views/KanbanView.tsx`, `web/src/views/SessionDetailView.tsx`, `README.md`, `docs/SECURITY.md`. Add a reproducible browser fixture mode to `dsh/rc3/integration-local.mjs` (`DEEPKODE_LOCAL_BROWSER_FIXTURE=<private-temp-path>`, creates only a fixture URL and disposable login handoff, cleans on exit).

**Interfaces:** Consumes capability response, confirmation request field and optional task evidence. Browser failure should leave the draft intact and show the server reason.

- [ ] **Document and run browser RED.** On the isolated fixture, sign in, register an external folder, open New card at a short viewport and check the exact canonical path, direct-edit warning, explicit confirmation before request, and disabled shell message. Complete a simulated write run and inspect changed files/diff. Verify controls remain reachable and an invalid root or competing run produces a usable error without losing input. Evidence: before screenshots or browser assertions and fixture response events.
- [ ] **Implement the smallest UI and docs.** Show `Local · no sandbox` and the folder path before every covered write action; require explicit confirmation through the shared client flow for create/rerun/follow-up. Render changes in task detail and preserve existing chat-only presentation. Document exact mise commands, owner login, `DEEPKODE_LOCAL_MODE`, external-root setup, manual test runs, memory behavior, and rollback. Never display a secret or claim local inference.
- [ ] **Run GREEN browser scenario with both Git and plain fixtures.** Confirm the browser produces the intended request, task progress reaches idle, changed files agree with disk, auth and closure remain intact, and no real remote traffic is used.
- [ ] **Run final gates.** `mise exec -- pnpm --dir web exec vite build`; `mise exec -- node --test dsh/test/auth.test.mjs`; `mise exec -- node dsh/rc3/integration-rc3.mjs`; `mise exec -- node dsh/rc3/integration-local.mjs --phase all`; `mise exec node@22.23.2 -- node --test dsh/test/session-log.test.mjs` with legacy dependencies already installed; `git diff --check`. Run the same local smoke on macOS only before claiming macOS support. Confirm temporary processes exited and app state was untouched. Commit only the reviewed lane after authorization.

## Execution handoff

Execute in dependency order: policy → gateway → task tools → memory → UI/verification. Use a fresh implementer and independent reviewer for each testable lane. Stop on Task 1 no-go or unresolved auth/host-command findings; do not present partial wiring as release-ready. Final evidence is a usable local quickstart and a tested source change, not a deployment. Existing draft and approved design remain unchanged by the execution handoff.
