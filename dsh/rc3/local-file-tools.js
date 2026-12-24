// Only these two scoped tools are exposed to eligible local card runs.
import { defineTool } from '@deepseek-ai/dsh-tools'

export function mountLocalFileTools(agentCtx, adapter, { sid, workspace, runs, agent }) {
  // Deny every inherited tool in this agent scope before registering our own.
  // If the registry cannot enumerate or restrict its inherited surface, fail closed.
  if (!agent) {
    throw Object.assign(new Error('Local file tool scope could not be verified (missing agent scope)'), { code: 'LOCAL_TOOL_SCOPE_FAILED' })
  }
  const inherited = agentCtx.tools.getAll(agent)
  if (inherited.length > 0) {
    agentCtx.tools.restrict({ deny: inherited.map((tool) => tool.name) })
  }

  const readTool = defineTool({
    name: 'read_workspace_text',
    description: 'Read a UTF-8 text file (at most 1 MiB) using a path relative to the selected local workspace. There is no shell tool.',
    parameters: {
      path: { type: 'string', required: true, description: 'Workspace-relative path, for example src/notes.txt' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute: async (args) => {
      runs.assertWriter(sid, workspace)
      const text = await adapter.readText(args.path)
      return { path: args.path, text }
    },
  })

  const writeTool = defineTool({
    name: 'write_workspace_text',
    description: 'Create or fully replace a UTF-8 text file (at most 1 MiB) inside the selected local workspace. This edits the original directory; there is no shell tool and no automatic rollback.',
    parameters: {
      path: { type: 'string', required: true, description: 'Workspace-relative path, for example src/notes.txt' },
      text: { type: 'string', required: true, description: 'Complete UTF-8 file contents to write.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          operation: { type: 'string', required: true, enum: ['created', 'modified'] },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `${value.operation === 'created' ? 'Created' : 'Updated'} ${value.path}` }],
    },
    execute: async (args) => {
      runs.assertWriter(sid, workspace)
      let before = null
      try { before = await adapter.readText(args.path) } catch { /* new file or adapter will reject the write */ }
      const result = await adapter.writeText(args.path, args.text)
      const after = await adapter.readText(args.path)
      runs.recordChange(sid, workspace, args.path, result.operation, before, after)
      return { path: args.path, operation: result.operation }
    },
  })

  agentCtx.tools.register(readTool)
  agentCtx.tools.register(writeTool)
  const effective = agentCtx.tools.getAll(agent)
  const names = effective.map((tool) => tool.name).sort()
  if (names.join(',') !== 'read_workspace_text,write_workspace_text') {
    throw Object.assign(
      new Error(`Local file tool scope could not be verified (visible: ${names.join(', ') || 'none'})`),
      { code: 'LOCAL_TOOL_SCOPE_FAILED' },
    )
  }
  return { tools: ['read_workspace_text', 'write_workspace_text'] }
}
