#!/usr/bin/env node
// RC3 is the default. Explicit custom Cordis files retain the legacy engine.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const requested = process.env.DEEPKODE_CORDIS ?? process.argv[2]
const defaultConfig = resolve(import.meta.dirname, 'cordis.yml')
if (!requested || requested === 'cordis.yml' || resolve(requested) === defaultConfig) {
  await import('./rc3/deepkode-rc3.mjs')
} else {
  const { boot, installFailLoud, loadLayeredEnv, resolveConfigPath } = await import('@deepseek-ai/dsh-app-boot')
  const name = 'deepkode'
  installFailLoud(name)
  loadLayeredEnv(name)
  const configPath = resolveConfigPath(requested === '--legacy' ? defaultConfig : requested, undefined)
  if (!existsSync(configPath)) throw new Error('Legacy Cordis configuration not found')
  const ctx = await boot(name, configPath)
  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    await ctx.fiber.dispose()
    process.exit(0)
  }
  process.stdin.on('end', close)
  process.on('SIGTERM', close)
  process.on('SIGINT', close)
}
