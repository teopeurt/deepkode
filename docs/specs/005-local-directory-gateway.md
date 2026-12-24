# Deepkode local directory mode

**Status:** scope agreed; awaiting explicit implementation go-ahead. No deployment authorized.

## Goal and scope

Run Deepkode on the same machine as the user's repositories, with the existing authenticated RC3 HTTP/WebSocket gateway and ordinary local filesystem directories. No Firecracker, containers, hosted runner, Nix or separate gateway service. Use mise and the existing owner login. “Gateway” here means Deepkode's own UI/API gateway; Hermes/Slack and off-device access are out of scope. Local mode is for a trusted single owner and repositories they control. It does not isolate code from the host. Hosted inference still sends model requests to the configured provider.

## What the repository already has

- `dsh/launcher.mjs` defaults to RC3. `dsh/rc3/deepkode-rc3.mjs` serves the UI, API and live connections from `127.0.0.1:3081` by default, with owner authentication. The current working tree has the mise setup, not a Nix dependency.
- `dsh/rc3/deepkode-api.js` already canonicalizes project directories and uses `DEEPKODE_FS_ROOTS`; absent that setting it defaults to the home directory. This controls gateway routes, not what a shell process can do.
- `dsh/rc3/deepkode-tasks.js` already sets the agent cwd. Card tasks attempt a Git worktree and can currently fall back to the project path. The default composition registers the tools infrastructure, but it does not mount working legacy file and shell tools.

## Proposed design

1. **Keep the existing gateway and make local execution explicit.** Add a server-side local-directory mode, off by default; keep the existing chat-only behavior otherwise. Local mode requires explicitly configured workspace roots, loopback binding, and the owner login. Reject missing or unusable roots; validate real paths at launch and again when creating or resuming a task. Keep credentials and state outside the workspace roots. No browser setting or prompt can turn on host execution.
2. **Use the registered directory as the workspace in this mode.** Accept ordinary directories with no Git requirement. For this v1, no automatic worktree in local-directory mode; edits affect original files directly. Preserve existing behavior in the other mode. Serialize write-capable runs per canonical directory and reject overlapping workspaces or conflicting runs; show the resolved path and an explicit “Local · no sandbox” warning before a write-capable run. For Git repos, report a diff; for non-Git directories, show changed paths rather than implying rollback support.
3. **Wire RC3-compatible tools through the existing task approval path.** Inspect the installed RC3 file/command APIs and prove a minimal fixture before picking the exact backend. Confine the structured file tools to the selected workspace (including symlink escapes). Gate local commands through owner approval, with no unattended shell or automatic fallback if the approval/tool path is unavailable. Use the resolved workspace as cwd, pass a minimal child environment rather than inheriting provider credentials, and bound execution time and output. A shell command still runs as the OS user and can use anything that user can access; cwd and environment filtering are not a security boundary. Do not mount these tools into ordinary chat or background KB/distillation by default.
4. **Package the local experience.** Start from the documented mise install/build commands and one foreground launcher invocation; document root setup, first login, provider choice, and adding a folder. A service installer, LAN exposure, Slack integration, multi-user access, and package distribution are separate decisions. The rollback is disabling local mode; this does not undo edits already made directly to files.

## Alternatives

- **Legacy composition:** contains prior tooling, but switching the product back would drop the validated RC3 default and model workflows. Do not use as the new installer.
- **Automatically enable host tools on every RC3 install:** less setup, but it changes existing installations and remote gateway risk without consent. Reject.
- **Always use Git worktrees:** convenient for diff/merge, but excludes ordinary non-Git folders and doesn't satisfy direct folder semantics. Can remain a later workspace choice, not a v1 requirement.

## Acceptance gates

- Build with `mise exec -- pnpm --dir web exec vite build`; rerun `mise exec -- node --test dsh/test/auth.test.mjs` and `mise exec -- node dsh/rc3/integration-rc3.mjs` with isolated fixture state.
- Add a dedicated local-mode integration test (new; command intended: `mise exec -- node dsh/rc3/integration-local.mjs`). Use one disposable Git repo and one plain directory. From the authenticated gateway, register both, make a known edit, approve and run a harmless test with a simulated provider, and verify the resulting diff or changed files. Confirm selected cwd and unchanged sibling files.
- Test signed-out requests, explicit disabled mode, missing roots, outside-root paths and symlinks, overlapping write tasks, owner refusal, and command timeout. Verify a synthetic provider-key marker is absent from the child environment; do not claim that shell access to the host filesystem or network is isolated.
- Browser walkthrough: Settings/owner login, register folder, create card, see exact path and local warning, approve test, view result, reopen the project after restart. Confirm layout works on a short viewport. Validate Linux first; if local install targets the user's Mac, repeat the same smoke on macOS before claiming support.

## Stop boundary

Deliver a tested source implementation and local quickstart after explicit approval of this proposal. No public deployment, no change to the running Tailscale service, and no existing data migration as part of this work.

## Protected application paths (required)

Deepkode must not be its own workspace. Reject the canonical Deepkode source checkout, installation directory, and application state directory, including descendants, enclosing roots, and symlink aliases. Apply the check at registration, task creation and resume, and on structured file operations. Reject broader roots that would make protected paths reachable. Test direct paths, aliases and ancestor roots alongside a positive control in a separate workspace.

Path checks are not a guarantee for unsandboxed shell commands: an owner-approved command running as the same OS user can bypass application-layer checks. If shell commands are in scope while this guarantee is required, run them under a dedicated nonprivileged OS identity that cannot access the protected paths, with no inherited protected handles or credentials. Verify the deny behavior using synthetic protected files and a writable external workspace. If those permissions cannot be established and verified on the target platform, keep shell tools disabled in this mode rather than weakening the guarantee. No microVM or container is required for this design.

## Agreed first release

- Start with folder-scoped file tools only. Shell tools and runner-account setup are deferred. The v1 gateway test makes an edit, reports its diff or changed files, and checks that shell is unavailable; the owner runs project tests manually. Command approval and timeout gates apply only to a later shell-enabled release.
- Preserve gateway-owned JSONL session history and SQLite project knowledge outside workspace roots. Verify persistence across restart, project-scoped note retrieval, and no file or shell tools in distillation. Disable model-based distillation in local mode unless a separate provider is explicitly configured; an absent or failed provider must not silently route to DeepSeek. Rule-based capture can remain available.
- Reuse the async gateway and serialize write-capable runs per canonical workspace. Do not introduce worker threads or a separate worker service for v1.
