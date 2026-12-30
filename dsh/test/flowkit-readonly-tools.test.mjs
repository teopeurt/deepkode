// Read-only local tool profile (P2-1): list/search/read over a temp workspace,
// path-escape rejection, ignore rules, deterministic caps and fail-closed scope.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalWorkspacePolicy, WorkspacePolicyError } from '../rc3/local-workspace-policy.js'
import { mountLocalFileTools } from '../rc3/local-file-tools.js'
import { apply as applyTasks } from '../rc3/deepkode-tasks.js'

function toolHarness({ ignoreRestriction = false, inherited = ['bash', 'read_file'] } = {}) {
  const visible = inherited.map((name) => ({ name }))
  const registered = []
  const tools = {
    getAll() { return [...visible] },
    restrict({ deny }) {
      if (!ignoreRestriction) {
        for (const name of deny) {
          const at = visible.findIndex((tool) => tool.name === name)
          if (at >= 0) visible.splice(at, 1)
        }
      }
      return () => {}
    },
    register(tool) {
      registered.push(tool)
      visible.push(tool)
    },
  }
  return { agentCtx: { tools }, registered, visible }
}

function mountTools(adapter, workspace, profile, harnessOptions) {
  const h = toolHarness(harnessOptions)
  const options = { sid: 'sid', workspace, runs: { assertWriter() {}, recordChange() {} }, agent: { id: 'agent' } }
  if (profile !== undefined) options.profile = profile
  const result = mountLocalFileTools(h.agentCtx, adapter, options)
  const byName = Object.fromEntries(h.registered.map((tool) => [tool.name, tool]))
  return { ...h, result, byName }
}

async function withFixture(setup, action) {
  const root = mkdtempSync(join(tmpdir(), 'deepkode-readonly-tools-'))
  const allowed = join(root, 'allowed')
  const workspace = join(allowed, 'workspace')
  const outside = join(root, 'outside')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outside)
  try {
    await setup?.({ root, allowed, workspace, outside })
    const policy = createLocalWorkspacePolicy({ roots: [allowed] })
    const adapter = policy.openWorkspace(workspace)
    try {
      return await action({ root, allowed, workspace, outside, adapter })
    } finally {
      adapter.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const isPolicyError = (code) => (error) => error instanceof WorkspacePolicyError && error.code === code

// ---------- 1. profiles and fail-closed registration ----------

test('default and workspace profiles keep exactly the two text tools', () => {
  const adapter = { readText: async () => '', writeText: async () => ({ operation: 'created' }), close() {} }
  for (const profile of [undefined, 'workspace']) {
    const m = mountTools(adapter, '/tmp/unused', profile)
    assert.deepEqual(m.result.tools, ['read_workspace_text', 'write_workspace_text'])
    assert.deepEqual(m.visible.map((tool) => tool.name).sort(), ['read_workspace_text', 'write_workspace_text'])
    assert.deepEqual(m.registered.map((tool) => tool.name), ['read_workspace_text', 'write_workspace_text'])
  }
})

test('readonly profile registers exactly read, list and search and denies inherited tools', () => {
  const adapter = { readText: async () => '', close() {} }
  const m = mountTools(adapter, '/tmp/unused', 'readonly')
  assert.deepEqual(m.result.tools, ['read_workspace_text', 'list_workspace', 'search_workspace_text'])
  assert.deepEqual(m.visible.map((tool) => tool.name).sort(), ['list_workspace', 'read_workspace_text', 'search_workspace_text'])
  assert.deepEqual(m.registered.map((tool) => tool.name), ['read_workspace_text', 'list_workspace', 'search_workspace_text'])
  assert.ok(!m.visible.some((tool) => tool.name === 'bash' || tool.name === 'read_file'))
})

test('readonly profile fails closed when restriction cannot remove inherited tools', () => {
  const adapter = { readText: async () => '', close() {} }
  assert.throws(
    () => mountTools(adapter, '/tmp/unused', 'readonly', { ignoreRestriction: true }),
    (error) => error.code === 'LOCAL_TOOL_SCOPE_FAILED' && /scope could not be verified/.test(error.message),
  )
})

test('unknown profile fails closed before registering any tool', () => {
  const adapter = { readText: async () => '', close() {} }
  const h = toolHarness()
  assert.throws(
    () => mountLocalFileTools(h.agentCtx, adapter, {
      sid: 'sid', workspace: '/tmp/unused', runs: { assertWriter() {}, recordChange() {} }, agent: { id: 'agent' }, profile: 'shell',
    }),
    (error) => error.code === 'LOCAL_TOOL_SCOPE_FAILED',
  )
  assert.deepEqual(h.registered, [])
})

// ---------- 2. list_workspace ----------

test('list_workspace lists relative entries, defaults to root depth 1 and skips ignored dirs and symlinks', async () => {
  await withFixture(({ workspace, outside }) => {
    writeFileSync(join(workspace, 'root.txt'), 'root')
    mkdirSync(join(workspace, 'nested', 'deep', 'deeper'), { recursive: true })
    writeFileSync(join(workspace, 'nested', 'other.txt'), 'other')
    writeFileSync(join(workspace, 'nested', 'deep', 'notes.txt'), 'notes')
    writeFileSync(join(workspace, 'nested', 'deep', 'deeper', 'leaf.txt'), 'leaf')
    for (const dir of ['.git', 'node_modules', '.state', '.runtime-abc']) {
      mkdirSync(join(workspace, dir), { recursive: true })
      writeFileSync(join(workspace, dir, 'hidden.txt'), 'hidden')
    }
    writeFileSync(join(outside, 'secret.txt'), 'needle outside')
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link-out.txt'))
    symlinkSync(outside, join(workspace, 'link-dir'))
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    const listed = await byName.list_workspace.execute({})
    assert.deepEqual(listed, {
      entries: [
        { path: 'nested', type: 'dir' },
        { path: 'root.txt', type: 'file', size: 4 },
      ],
      truncated: false,
    })

    const depth1 = await byName.list_workspace.execute({ path: 'nested', depth: 1 })
    assert.deepEqual(depth1.entries, [
      { path: 'nested/deep', type: 'dir' },
      { path: 'nested/other.txt', type: 'file', size: 5 },
    ])

    const depth2 = await byName.list_workspace.execute({ path: 'nested', depth: 2 })
    assert.deepEqual(depth2.entries.map((entry) => `${entry.path}:${entry.type}`), [
      'nested/deep:dir',
      'nested/deep/deeper:dir',
      'nested/deep/notes.txt:file',
      'nested/other.txt:file',
    ])

    const depth3 = await byName.list_workspace.execute({ path: 'nested', depth: 3 })
    assert.deepEqual(depth3.entries.map((entry) => `${entry.path}:${entry.type}`), [
      'nested/deep:dir',
      'nested/deep/deeper:dir',
      'nested/deep/deeper/leaf.txt:file',
      'nested/deep/notes.txt:file',
      'nested/other.txt:file',
    ])
    assert.equal(depth3.truncated, false)

    for (const depth of [0, 4, 1.5, '2']) {
      await assert.rejects(() => byName.list_workspace.execute({ path: '.', depth }), /depth/)
    }
  })
})

test('list_workspace caps at 200 entries deterministically', async () => {
  await withFixture(({ workspace }) => {
    mkdirSync(join(workspace, 'many'))
    for (let i = 0; i < 250; i++) writeFileSync(join(workspace, 'many', `f${String(i).padStart(3, '0')}.txt`), 'x')
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    const first = await byName.list_workspace.execute({ path: 'many', depth: 1 })
    const second = await byName.list_workspace.execute({ path: 'many', depth: 1 })
    assert.equal(first.entries.length, 200)
    assert.equal(first.truncated, true)
    assert.equal(first.entries[0].path, 'many/f000.txt')
    assert.equal(first.entries[199].path, 'many/f199.txt')
    assert.deepEqual(second, first)
  })
})

test('list_workspace rejects traversal, absolute paths and symlink escapes', async () => {
  await withFixture(({ workspace, outside }) => {
    mkdirSync(join(workspace, 'sub'))
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    symlinkSync(outside, join(workspace, 'link-dir'))
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    for (const path of ['../', '/etc', 'sub/../../outside', 'a\\b']) {
      await assert.rejects(() => byName.list_workspace.execute({ path }), isPolicyError('LOCAL_WORKSPACE_REJECTED'))
    }
    await assert.rejects(() => byName.list_workspace.execute({ path: 'link-dir' }), isPolicyError('LOCAL_FILE_REJECTED'))
  })
})

// ---------- 3. search_workspace_text ----------

test('search_workspace_text returns literal 1-based matches, trims lines and skips binary, large, ignored and symlinked files', async () => {
  await withFixture(({ workspace, outside }) => {
    writeFileSync(join(workspace, 'root.txt'), 'alpha\nneedle root line two\n')
    mkdirSync(join(workspace, 'nested'))
    writeFileSync(join(workspace, 'nested', 'notes.txt'), 'first\n  needle nested line two  \n')
    writeFileSync(join(workspace, 'long.txt'), `needle ${'z'.repeat(400)}\n`)
    writeFileSync(join(workspace, 'binary.bin'), Buffer.concat([Buffer.from('needle\0binary\n')]))
    writeFileSync(join(workspace, 'large.txt'), `needle\n${'x'.repeat(256 * 1024)}`)
    for (const dir of ['.git', 'node_modules', '.state', '.runtime-xyz']) {
      mkdirSync(join(workspace, dir), { recursive: true })
      writeFileSync(join(workspace, dir, 'hidden.txt'), 'needle hidden\n')
    }
    writeFileSync(join(outside, 'secret.txt'), 'needle outside\n')
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link-out.txt'))
    symlinkSync(outside, join(workspace, 'link-dir'))
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    const found = await byName.search_workspace_text.execute({ query: 'needle' })
    assert.equal(found.truncated, false)
    assert.deepEqual(found.matches.map((m) => `${m.path}:${m.line}`), [
      'long.txt:1',
      'nested/notes.txt:2',
      'root.txt:2',
    ])
    assert.equal(found.matches[0].text.length, 300)
    assert.ok(found.matches[0].text.startsWith('needle '))
    assert.equal(found.matches[1].text, 'needle nested line two')
    assert.equal(found.matches[2].text, 'needle root line two')
    assert.ok(found.scanned <= 200)
    assert.ok(!found.matches.some((m) => /binary|large|\.git|node_modules|\.state|\.runtime|link|outside/.test(m.path)))
  })
})

test('search_workspace_text treats the query as literal text and supports path scoping', async () => {
  await withFixture(({ workspace }) => {
    writeFileSync(join(workspace, 'regex.txt'), 'axb\na.b[ literal\n')
    writeFileSync(join(workspace, 'other.txt'), 'needle elsewhere\n')
    mkdirSync(join(workspace, 'sub'))
    writeFileSync(join(workspace, 'sub', 'in.txt'), 'needle inside\n')
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    const literal = await byName.search_workspace_text.execute({ query: 'a.b[' })
    assert.deepEqual(literal.matches, [{ path: 'regex.txt', line: 2, text: 'a.b[ literal' }])

    const star = await byName.search_workspace_text.execute({ query: '.*' })
    assert.deepEqual(star.matches, [])

    const scopedDir = await byName.search_workspace_text.execute({ query: 'needle', path: 'sub' })
    assert.deepEqual(scopedDir.matches, [{ path: 'sub/in.txt', line: 1, text: 'needle inside' }])

    const scopedFile = await byName.search_workspace_text.execute({ query: 'needle', path: 'other.txt' })
    assert.deepEqual(scopedFile.matches, [{ path: 'other.txt', line: 1, text: 'needle elsewhere' }])

    for (const query of ['', 'x'.repeat(201)]) {
      await assert.rejects(() => byName.search_workspace_text.execute({ query }), /query/)
    }
    for (const path of ['../', '/etc', 'sub/../../outside']) {
      await assert.rejects(() => byName.search_workspace_text.execute({ query: 'needle', path }), isPolicyError('LOCAL_WORKSPACE_REJECTED'))
    }
  })
})

test('search_workspace_text rejects symlink escapes', async () => {
  await withFixture(({ workspace, outside }) => {
    writeFileSync(join(outside, 'secret.txt'), 'needle outside\n')
    symlinkSync(outside, join(workspace, 'link-dir'))
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link-out.txt'))
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    await assert.rejects(() => byName.search_workspace_text.execute({ query: 'needle', path: 'link-dir' }), isPolicyError('LOCAL_FILE_REJECTED'))
    await assert.rejects(() => byName.search_workspace_text.execute({ query: 'needle', path: 'link-out.txt' }), isPolicyError('LOCAL_FILE_REJECTED'))
    const all = await byName.search_workspace_text.execute({ query: 'needle' })
    assert.deepEqual(all.matches, [])
  })
})

test('search_workspace_text caps at 50 matches and 200 files deterministically', async () => {
  await withFixture(({ workspace }) => {
    const lines = Array.from({ length: 60 }, (_, i) => `needle ${i + 1}`).join('\n')
    writeFileSync(join(workspace, 'many-lines.txt'), `${lines}\n`)
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    const first = await byName.search_workspace_text.execute({ query: 'needle' })
    const second = await byName.search_workspace_text.execute({ query: 'needle' })
    assert.equal(first.matches.length, 50)
    assert.equal(first.truncated, true)
    assert.equal(first.matches[0].line, 1)
    assert.equal(first.matches[0].text, 'needle 1')
    assert.equal(first.matches[49].line, 50)
    assert.equal(first.matches[49].text, 'needle 50')
    assert.deepEqual(second, first)
  })

  await withFixture(({ workspace }) => {
    for (let i = 0; i < 210; i++) {
      const name = `f${String(i).padStart(3, '0')}.txt`
      writeFileSync(join(workspace, name), i >= 200 ? 'late-needle\n' : 'none\n')
    }
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    const first = await byName.search_workspace_text.execute({ query: 'late-needle' })
    const second = await byName.search_workspace_text.execute({ query: 'late-needle' })
    assert.deepEqual(first.matches, [])
    assert.equal(first.scanned, 200)
    assert.equal(first.truncated, true)
    assert.deepEqual(second, first)
  })
})

test('readonly read_workspace_text keeps rejecting escapes and symlinks', async () => {
  await withFixture(({ workspace, outside }) => {
    writeFileSync(join(workspace, 'ok.txt'), 'ok\n')
    writeFileSync(join(outside, 'secret.txt'), 'outside\n')
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'link-out.txt'))
  }, async ({ workspace, adapter }) => {
    const { byName } = mountTools(adapter, workspace, 'readonly')
    assert.deepEqual(await byName.read_workspace_text.execute({ path: 'ok.txt' }), { path: 'ok.txt', text: 'ok\n' })
    for (const path of ['../secret.txt', '/etc/passwd', 'sub/../../outside/secret.txt']) {
      await assert.rejects(() => byName.read_workspace_text.execute({ path }), isPolicyError('LOCAL_WORKSPACE_REJECTED'))
    }
    await assert.rejects(() => byName.read_workspace_text.execute({ path: 'link-out.txt' }), isPolicyError('LOCAL_FILE_REJECTED'))
  })
})

// ---------- 4. runWorkflowAgent toolsProfile plumbing ----------

test('runWorkflowAgent mounts the requested tools profile and defaults to workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'deepkode-workflow-profile-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'note.txt'), 'hello\n')
  const created = []
  const agents = {
    async create({ sessionId, setup }) {
      const events = []
      const agent = {
        id: sessionId,
        status: 'working',
        lastError: null,
        session: { readEvents: async () => [...events] },
        model: { select() {}, current() { return null } },
        whenIdle: () => Promise.resolve(),
        cancel() { this.status = 'cancelled' },
        followup() {
          events.push({ type: 'assistant/message', message: { content: [{ type: 'text', text: '{"ok":true}' }] } })
          this.status = 'ready'
        },
        tools: {
          registered: [],
          denied: [],
          inherited: [{ name: 'bash' }],
          getAll() { return [...this.inherited, ...this.registered].filter((t) => !this.denied.includes(t.name)) },
          restrict({ deny }) { this.denied.push(...deny) },
          register(tool) { this.registered.push(tool) },
        },
        systemPrompt: { getSectionOrder() { return 0 }, section() { return () => {} } },
      }
      created.push(agent)
      await setup({ tools: agent.tools, systemPrompt: agent.systemPrompt }, agent)
      return { agent }
    },
    get() { return null },
  }
  const provided = {}
  const ctx = {
    agents,
    sessions: { flush: async () => true },
    llm: { isModelInCatalog: async () => true },
    get(name) {
      if (name === 'deepkodeBoard') return { projection: { projects: {} } }
      if (name === 'deepkodeStorage') return { storage: { getConfig: () => null } }
      return null
    },
    provide(name, service) { provided[name] = service },
  }
  applyTasks(ctx, {})
  try {
    await provided.deepkodeTasks.runWorkflowAgent({ cwd: workspace, prompt: 'inspect', toolsProfile: 'readonly' })
    assert.deepEqual(created[0].tools.registered.map((t) => t.name).sort(), ['list_workspace', 'read_workspace_text', 'search_workspace_text'])
    assert.ok(created[0].tools.denied.includes('bash'))

    await provided.deepkodeTasks.runWorkflowAgent({ cwd: workspace, prompt: 'edit' })
    assert.deepEqual(created[1].tools.registered.map((t) => t.name).sort(), ['read_workspace_text', 'write_workspace_text'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
