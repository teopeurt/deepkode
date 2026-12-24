import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import * as fs from 'node:fs'
import { mkdtempSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createFlowkitActivityBridge } from '../rc3/flowkit-activity-bridge.js'
import { createScriptedActivities } from '../rc3/flowkit-activities.js'

// Unix sockets have a ~108-byte sun_path limit; os.tmpdir() may resolve to a
// longer session-specific scratch dir, so pin the socket dir to /tmp.
const root = mkdtempSync('/tmp/flowkit-bridge-')
after(() => fs.rmSync(root, { recursive: true, force: true }))

function socketPath(name) {
  return join(root, `${name}.sock`)
}

function connectAndSend(path, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path)
    let buffer = ''
    let settled = false
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      socket.destroy()
      fn(value)
    }
    socket.on('error', (error) => settle(reject, error))
    socket.on('close', () => settle(reject, new Error('connection closed without a response')))
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      if (!buffer.includes('\n')) return
      const line = buffer.slice(0, buffer.indexOf('\n'))
      try {
        settle(resolve, JSON.parse(line))
      } catch (error) {
        settle(reject, error)
      }
    })
  })
}

test('bridge serves one JSON request per connection with an ok/output envelope', async () => {
  const path = socketPath('happy')
  const seen = []
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: {
      'kernel.system_step': async ({ context, input }) => {
        seen.push({ context, input })
        return { ok: true, output: { echo: input } }
      },
    },
  })
  await bridge.start()
  assert.equal(bridge.address(), path)

  assert.equal(statSync(path).mode & 0o777, 0o600, 'socket is mode 0600')
  assert.equal(statSync(root).mode & 0o777, 0o700, 'socket directory is mode 0700')

  const response = await connectAndSend(path, JSON.stringify({
    v: 1,
    token: 'secret-token',
    context: { namespace: 'deepkode', runId: 'run-1' },
    handler: 'kernel.system_step',
    input: { ref: 'triage' },
  }) + '\n')
  assert.equal(response.ok, true)
  assert.deepEqual(response.output, { echo: { ref: 'triage' } })
  assert.deepEqual(seen, [{ context: { namespace: 'deepkode', runId: 'run-1' }, input: { ref: 'triage' } }])

  await bridge.stop()
})

test('wrong token returns unauthorized without invoking the handler', async () => {
  const path = socketPath('token')
  let calls = 0
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: { 'kernel.system_step': async () => { calls += 1; return { ok: true, output: {} } } },
  })
  await bridge.start()

  const response = await connectAndSend(path, JSON.stringify({
    v: 1,
    token: 'wrong-token',
    context: {},
    handler: 'kernel.system_step',
    input: {},
  }) + '\n')
  assert.equal(response.ok, false)
  assert.match(response.error, /unauthorized/)
  assert.equal(response.retryable, false)
  assert.equal(calls, 0)

  await bridge.stop()
})

test('unsupported protocol version is rejected', async () => {
  const path = socketPath('version')
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: { 'kernel.system_step': async () => ({ ok: true, output: {} }) },
  })
  await bridge.start()

  const response = await connectAndSend(path, JSON.stringify({
    v: 2,
    token: 'secret-token',
    context: {},
    handler: 'kernel.system_step',
    input: {},
  }) + '\n')
  assert.equal(response.ok, false)
  assert.match(response.error, /version/)

  await bridge.stop()
})

test('malformed JSON gets an error response and the bridge stays alive', async () => {
  const path = socketPath('malformed')
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: {
      'kernel.system_step': async ({ input }) => ({ ok: true, output: { echo: input } }),
    },
  })
  await bridge.start()

  const bad = await connectAndSend(path, '{not json\n')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /malformed/i)

  const good = await connectAndSend(path, JSON.stringify({
    v: 1, token: 'secret-token', context: {}, handler: 'kernel.system_step', input: { n: 1 },
  }) + '\n')
  assert.equal(good.ok, true)
  assert.deepEqual(good.output, { echo: { n: 1 } })

  await bridge.stop()
})

test('oversized request line is rejected and the bridge stays alive', async () => {
  const path = socketPath('oversized')
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: {
      'kernel.system_step': async ({ input }) => ({ ok: true, output: { echo: input } }),
    },
  })
  await bridge.start()

  const oversized = 'x'.repeat(1024 * 1024 + 16) + '\n'
  const response = await connectAndSend(path, oversized)
  assert.equal(response.ok, false)
  assert.match(response.error, /1 MiB|oversized|too large/i)

  const good = await connectAndSend(path, JSON.stringify({
    v: 1, token: 'secret-token', context: {}, handler: 'kernel.system_step', input: { n: 2 },
  }) + '\n')
  assert.equal(good.ok, true)
  assert.deepEqual(good.output, { echo: { n: 2 } })

  await bridge.stop()
})

test('unknown handler and thrown handler errors keep the envelope contract', async () => {
  const path = socketPath('errors')
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: {
      'kernel.system_step': async () => {
        const error = new Error('activity exploded')
        error.retryable = false
        throw error
      },
    },
  })
  await bridge.start()

  const unknown = await connectAndSend(path, JSON.stringify({
    v: 1, token: 'secret-token', context: {}, handler: 'kernel.nope', input: {},
  }) + '\n')
  assert.equal(unknown.ok, false)
  assert.match(unknown.error, /unknown handler/)
  assert.equal(unknown.retryable, false)

  const thrown = await connectAndSend(path, JSON.stringify({
    v: 1, token: 'secret-token', context: {}, handler: 'kernel.system_step', input: {},
  }) + '\n')
  assert.equal(thrown.ok, false)
  assert.equal(thrown.error, 'activity exploded')
  assert.equal(thrown.retryable, false)

  await bridge.stop()
})

test('duplicate start on a live bridge is rejected; stop removes the socket', async () => {
  const path = socketPath('lifecycle')
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: { 'kernel.system_step': async () => ({ ok: true, output: {} }) },
  })
  await bridge.start()
  await assert.rejects(() => bridge.start(), /already started/)

  await bridge.stop()
  assert.equal(fs.existsSync(path), false, 'socket file removed on stop')

  await bridge.start()
  assert.equal(fs.existsSync(path), true)
  await bridge.stop()
  assert.equal(fs.existsSync(path), false)
})

test('scripted activities produce Spec §4 fact/task shapes through the bridge', async () => {
  const path = socketPath('scripted')
  const scenario = {
    triage: 'proceed',
    assess: ['revise', 'proceed'],
    tasks: [
      { id: 't1', agent: 'coder', input: { goal: 'fix' } },
      { agent: 'tester' },
    ],
    synthesis: 'all done',
  }
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: createScriptedActivities({ scenario }),
  })
  await bridge.start()

  const call = (handler, input, context = {}) => connectAndSend(path, JSON.stringify({
    v: 1, token: 'secret-token', context, handler, input,
  }) + '\n')

  const triage = await call('kernel.system_step', { ref: 'triage' })
  assert.equal(triage.ok, true)
  assert.deepEqual(triage.output, { triage: { route: 'proceed', summary: 'scripted triage' } })

  const assessRound1 = await call('kernel.system_step', { ref: 'assess_code', entry_epoch: 0 })
  assert.equal(assessRound1.ok, true)
  assert.deepEqual(assessRound1.output, { assess: { verdict: 'revise', round: 1, findings: 'scripted' } })

  const assessRound2 = await call('kernel.system_step', { ref: 'assess_code', entry_epoch: 1 })
  assert.equal(assessRound2.ok, true)
  assert.deepEqual(assessRound2.output, { assess: { verdict: 'proceed', round: 2, findings: 'scripted' } })

  const plan = await call('kernel.plan', {})
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.output, { tasks: [
    { id: 't1', agent: 'coder', input: { goal: 'fix' } },
    { id: 't2', agent: 'tester', input: {} },
  ] })

  const branchTask = await call('kernel.branch_task', { taskId: 't1', agent: 'coder', input: { goal: 'fix' } })
  assert.equal(branchTask.ok, true)
  assert.deepEqual(branchTask.output, { taskId: 't1', summary: 'completed t1', evidence: [] })

  const synthesize = await call('kernel.synthesize', {}, {
    facts: {},
    tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'completed' }],
  })
  assert.equal(synthesize.ok, true)
  assert.deepEqual(synthesize.output, { output: { summary: 'all done', results: 2 } })

  const routeTriage = await call('kernel.rule', { rule: 'routeTriage' }, { facts: { triage: { route: 'proceed' } } })
  assert.equal(routeTriage.ok, true)
  assert.deepEqual(routeTriage.output, { action: 'proceed' })

  const routeAssess = await call('kernel.rule', { rule: 'routeAssess' }, { facts: { assess: { verdict: 'revise' } } })
  assert.equal(routeAssess.ok, true)
  assert.deepEqual(routeAssess.output, { action: 'revise' })

  const allDone = await call('kernel.rule', { rule: 'allTasksCompleted' }, {
    tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'completed' }],
  })
  assert.equal(allDone.ok, true)
  assert.deepEqual(allDone.output, { action: 'complete' })

  const pendingTask = await call('kernel.rule', { rule: 'allTasksCompleted' }, {
    tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'pending' }],
  })
  assert.equal(pendingTask.ok, true)
  assert.deepEqual(pendingTask.output, { action: 'fail' })

  await bridge.stop()
})

test('scripted plan rejects duplicate task ids with a non-retryable error', async () => {
  const path = socketPath('bad-plan')
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: createScriptedActivities({ scenario: { tasks: [
      { id: 'dup', agent: 'coder' },
      { id: 'dup', agent: 'tester' },
    ] } }),
  })
  await bridge.start()

  const response = await connectAndSend(path, JSON.stringify({
    v: 1, token: 'secret-token', context: {}, handler: 'kernel.plan', input: {},
  }) + '\n')
  assert.equal(response.ok, false)
  assert.match(response.error, /duplicate task id/)
  assert.equal(response.retryable, false)

  await bridge.stop()
})

test('scripted plan enforces nonempty tasks, allowed agents, and the 8-task cap', async () => {
  const path = socketPath('plan-rules')
  const bridge = createFlowkitActivityBridge({
    socketPath: path,
    token: 'secret-token',
    handlers: createScriptedActivities({ scenario: {} }),
  })
  await bridge.start()

  const call = (scenario) => {
    const activities = createScriptedActivities({ scenario })
    return activities['kernel.plan']({ context: {}, input: {} })
  }

  const empty = await call({ tasks: [] })
  assert.equal(empty.ok, false)
  assert.match(empty.error, /no tasks/)
  assert.equal(empty.retryable, false)

  const badAgent = await call({ tasks: [{ id: 't1', agent: 'reviewer' }] })
  assert.equal(badAgent.ok, false)
  assert.match(badAgent.error, /agent/)
  assert.equal(badAgent.retryable, false)

  const tooMany = await call({ tasks: Array.from({ length: 9 }, (_, i) => ({ id: `t${i + 1}` })) })
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.error, /8/)
  assert.equal(tooMany.retryable, false)

  await bridge.stop()
})
