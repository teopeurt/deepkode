# Deepkode toolchain

Use [mise](https://mise.jdx.dev/) from the repository root. `mise.toml` pins Node and pnpm for the web app and the RC3 engine. No host-wide Node installation or shell hook is required.

```bash
mise trust ./mise.toml
mise install
mise exec -- pnpm --dir web install --frozen-lockfile
mise exec -- pnpm --dir dsh/rc3 install --frozen-lockfile
mise exec -- pnpm --dir web exec vite build
mise exec -- node dsh/launcher.mjs
```

Run the RC3 acceptance test with `mise exec -- node dsh/rc3/integration-rc3.mjs`. For the legacy composition only, install its dependencies separately with Node 22 (`mise exec node@22.23.2 -- pnpm --dir dsh install --frozen-lockfile`).
