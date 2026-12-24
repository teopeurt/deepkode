# dsh engine composition

deepkode's engine layer: a spawned dsh (Node) child process. Control goes over ACP (stdin/stdout); observation goes through the JSONL session logs (`.sessions/`).

## Default engine (DSH 0.3.0-rc.3)

Use the [root quickstart](../README.md) to install, build and launch. `node dsh/launcher.mjs` runs RC3; the former `cordis.yml` argument also selects RC3. The nested `rc3` package pins an independent toolchain and dependency graph so legacy diagnostics still work. RC3 shares the board, projection, storage and static hosting code with `dsh/`, and keeps runtime-specific auth, API, task orchestration and replay adapters in `rc3/`.

RC3 defaults to `dsh/rc3/.state/` for the owner password hash, DSH home, database and JSONL sessions. Keep that state private. Override `DEEPKODE_AUTH_FILE`, `DSH_HOME`, `DEEPKODE_DB`, `DEEPKODE_SESSIONS_ROOT` and `DEEPKODE_FS_ROOTS` only with intentional server-owned paths. Do not point RC3 at a legacy session root; migration has not been verified. Legacy shell/file tools and agent presets are not mounted by RC3.

Upgrading from the pre-rename RC3 build? Follow the [state and configuration mapping](../docs/specs/004-deepkode-rename.md#upgrading-an-existing-rc3-deployment) rather than starting with the new state defaults.

**Settings → Model** accepts separate keys for DeepSeek, OpenAI and Anthropic and exposes their catalogs. A saved key is not a successful provider connection. Custom routes may still be configured by the operator with `DEEPKODE_PROVIDER_CONFIG`; browser-managed custom routes and more credential types are covered in the [provider integration design](../docs/specs/003-provider-integrations.md).

## Legacy composition (cordis.yml)

To run it intentionally, install the legacy dependencies in `dsh/` and use `node dsh/launcher.mjs --legacy` from the repository root, or select a specific legacy diagnostic composition by path. Keep its state separate from RC3.

A granular spine (modeled on dsh's headless-agent composition) + an ACP control channel:

- **No session-query**: an architectural decision (architecture-v1.md §2.1) —— observation = tailing the JSONL logs; we build the derived index ourselves (SQLite on the Rust side).
- **No dependency on the acp-demo bundle**: it unconditionally mounts SessionQuerySqlite (needs an extra DB), and it is a demo composition.
- One agent per task: `agent-spine` has `agents: []`; ACP `session/new` creates them on demand.
- Model: `deepseek-v4-flash` (P0 default; the tiering strategy is in spec §6).

## Where dependencies come from

`~/.dsh/source/current` (the compiled install after each branch pull). `dsh/node_modules` is a symlink farm (the same pattern as dsh's own `$DSH_HOME/profiles/node_modules`), rebuilt with:

```sh
# Rebuild the package.json dependencies + symlinks from the bare plugin names in the current cordis.yml
python3 - <<'PY'
import re, subprocess, os, json
D = os.path.expanduser('~/.dsh/source/current')
s = open('cordis.yml').read()
names = sorted(set(re.findall(r"name: '(@deepseek-ai/[^']+)'", s))) + ['@deepseek-ai/dsh-app-boot']
deps = {}
for n in sorted(set(names)):
    out = subprocess.run(['grep','-rl',f'"name": "{n}"','--include=package.json','packages'],
                         cwd=D, capture_output=True, text=True).stdout.split()
    if out:
        deps[n] = f"file:{D}/{os.path.dirname(out[0])}"
json.dump({"name":"deepkode-dsh","private":True,"type":"module","dependencies":deps},
          open('package.json','w'), indent=2, ensure_ascii=False)
for n, spec in deps.items():
    t = os.path.normpath(os.path.join('node_modules', n))
    os.makedirs(os.path.dirname(t), exist_ok=True)
    if os.path.lexists(t): os.remove(t)
    os.symlink(os.path.normpath(spec.replace('file:','')), t)
PY
# tsx (the loader needs tsx to resolve config-relative bare package names; dsh itself also starts with node --import tsx/esm)
ln -sfn ~/.dsh/source/current/node_modules/tsx node_modules/tsx
```

## Running (important: cwd must be the dsh checkout root)

The loader resolves bare plugin names via tsconfig `paths`, and tsx finds the tsconfig by **cwd** ——
so you **must start from the dsh checkout root** (same as `pnpm dsh` running from source; the current default is
`~/Code/github/opensource/test-kalifun`, overridable with `DEEPKODE_DSH_ROOT`).
Use absolute paths, and set persistence/workspace via environment variables (so nothing is written into the checkout):

```sh
DSH_ROOT=~/Code/github/opensource/test-kalifun
cd $DSH_ROOT
mkdir -p $PWD/../deepkode-sessions   # sessions outside the repo? see below

DEEPKODE_SESSIONS_ROOT=~/.dsh/source/current/.sessions \
DEEPKODE_WORKSPACE=~                       \
node --import tsx/esm /path/to/deepkode/dsh/launcher.mjs /path/to/deepkode/dsh/cordis.yml
# Keep it running: stdin/stdout is the ACP channel (the Rust product service spawns it, see crates/spawn)
```

The Rust `spawn` module already implements this shape (cwd = install root + absolute paths + DEEPKODE_* environment variables).

## Caveats

- **After changing the compression config you must clear `.sessions/`**: the backend detects the old artifact format
  (`.jsonl.zstd` vs `.jsonl`) and refuses to load on a format mismatch.
