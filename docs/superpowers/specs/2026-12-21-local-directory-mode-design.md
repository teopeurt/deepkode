# Deepkode local directory mode — design

**Status:** Design written for review. Implementation and deployment are not authorized. This is the Superpowers design based on the scope agreed in [the earlier proposal](../../specs/005-local-directory-gateway.md). This document supersedes that proposal wherever the earlier text described shell tools or shell acceptance tests for v1.

## Goal and scope

A single owner runs Deepkode on their computer using mise and the existing authenticated RC3 HTTP/WebSocket gateway. The owner registers an ordinary local directory and starts a card task that can read and edit that directory. Git is optional. This is direct editing of original files, not a sandbox, worktree, remote runner, or transaction with automatic rollback. Tests and other commands are run manually by the owner in v1. No Nix, containers, Firecracker, new service, worker threads, or off-device gateway access is required. Existing chat and model-selection behavior remains available.

## Approaches considered

| Approach | Decision |
|---|---|
| Reuse RC3 gateway with opt-in, folder-scoped structured file tools | **Chosen.** Keeps the existing login, settings, and memory, supports plain directories, and avoids running arbitrary shell commands. |
| Enable shell commands as the login user | **Rejected.** A process can access anything that identity can. Its working directory is not an access boundary. A separately permissioned OS account can be designed later if command execution is needed. |
| Use Git worktrees or a separate runner for every task | **Deferred.** Worktrees are useful for Git workflows, but do not support plain-directory semantics or protect host files. A separate runner is outside the agreed v1 scope. |

## 1. Gateway and workspace boundary

- Local directory mode is a server-side opt-in, off by default. Keep the current RC3 launcher, owner authentication and loopback binding. A prompt or browser setting cannot enable it. In this mode, reject non-loopback gateway access, including reverse-proxy use; binding alone does not enforce that. The existing remote deployment remains unchanged when the mode is off.
- Require explicit allowed workspace roots; do not apply the current home-directory fallback in this mode. Registered project paths, not paths proposed by a model or passed in a task body, determine the workspace. Use canonical paths and segment-aware comparisons. Reject overlapping registered workspaces in local mode rather than allowing two task owners to write the same subtree.
- Protect the Deepkode checkout, installed runtime, state, session store, and credential locations, including configured overrides. Registration must reject the protected path itself, descendants and enclosing workspace roots. Reject aliases and validate again at task start/resume and file operation time. Resolve the real parent for creation; do not follow links or write through hard-linked files where that could modify a protected file. Before choosing the RC3 tool adapter, prove that its path handling and write behavior enforce the boundary, including path changes while a task is active. If the boundary cannot be enforced on a supported platform, leave the file tool unavailable there.
- Mount only the approved structured file tools into eligible card sessions; never enable shell, generic process, script, subagent, or workflow tools as a substitute. Audit existing gateway task, acceptance, and resume paths so none can start project-controlled commands on behalf of local mode. If policy or tool attachment fails, reject the run rather than falling back to unrestricted tools or another directory.

## 2. Task lifecycle and UI

Show the resolved folder path and **Local · no sandbox** before the owner confirms a write-capable run. Explain that changes affect original files and that the owner runs project tests manually. Start the task in its registered directory with no automatic worktree in this mode. Serialize write-capable runs per canonical workspace; if a second run arrives while the first holds the workspace, report the conflict. Do not release that claim on a cancellation request until the run can no longer write. Revalidate mode, workspace, and tool scope when resuming.

Track paths touched by successful tool writes. Show per-run changed paths for a plain directory and a diff for the affected paths in a Git repo. A Git diff against the index can also contain earlier user edits, so label it as such unless it is computed against a pre-run baseline. Never claim transactional rollback or assign unrelated changes to the task. Hosts can use the app concurrently for ordinary chat, status and memory reads through the existing async gateway.

## 3. Memory and provider routing

Keep session history in the existing JSONL store and project notes in SQLite. The gateway owns both; neither belongs inside a task workspace or is exposed through file tools. Keep existing storage contracts and state paths intact. Reusing the same state paths preserves existing history; a fresh installation starts empty. Retrieve notes for the task's project as context rather than granting the task raw database access.

Rule-based capture can remain available. Model-based distillation in local mode is off unless a provider and model are explicitly configured for that purpose. Never use the current hard-coded DeepSeek route as a fallback. Distillation is text-only; if the tool-free scope cannot be guaranteed, skip model-based distillation and surface the reason safely. A hosted model can still receive task or retrieved memory content; local workspace and storage do not imply offline inference.

## Verification and release boundary

1. **Workspace policy:** fixtures for a legitimate external folder, missing roots, protected checkout/state/credential paths, ancestors, symlinks, hard links and path replacement. Verify protected fixture bytes remain unchanged and a legitimate workspace write succeeds. No real credentials or paths outside disposable fixtures in destructive tests.
2. **Gateway and task lifecycle:** test default-off, owner authentication, proxied/nonlocal denial, explicit path binding, duplicate writes, cancellation, resume revalidation, and no shell or process tools. Use one disposable Git repo and one plain directory. Through the gateway, have a simulated provider request an edit and confirm the resulting diff or path list without running a user task command. Verify a sibling folder remains unchanged.
3. **Memory:** record history and a note, restart and verify both. Confirm retrieval stays project-scoped and that the existing configured model still handles normal chats. Verify default distillation makes no model request, and explicit distillation uses only its selected route with no file or process tools. A rejected or unavailable configured route must not call another provider.
4. **Browser and regression:** owner signs in, registers an external folder, sees the exact path and local warning, confirms a card run, and sees its edited files on a short viewport. Run the existing auth suite, RC3 integration, Session Log suite with its legacy dependencies where required, and production web build under mise. Run Linux first; claim macOS support only after a real macOS smoke check.

Rollback disables local mode and returns to the current RC3 behavior. It does not undo file edits. No data migration, public deployment, or changes to the existing Tailscale service are in scope. The next Superpowers step, after this written design is reviewed, is a separate tests-first implementation plan with exact file ownership and verification commands.
