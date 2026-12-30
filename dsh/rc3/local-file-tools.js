// Scoped local file tools: the workspace profile can read/write two text tools;
// the readonly profile can only read, list and search the selected workspace.
import { defineTool } from '@deepseek-ai/dsh-tools'

const PROFILES = {
  workspace: ['read_workspace_text', 'write_workspace_text'],
  readonly: ['read_workspace_text', 'list_workspace', 'search_workspace_text'],
}
const EXPECTED_EFFECTIVE = {
  workspace: 'read_workspace_text,write_workspace_text',
  readonly: 'list_workspace,read_workspace_text,search_workspace_text',
}
const invalidArgs = (message) => Object.assign(new Error(message), { code: 'LOCAL_TOOL_ARGS_INVALID' })

export function mountLocalFileTools(agentCtx, adapter, { sid, workspace, runs, agent, profile = 'workspace' }) {
  if (!Object.hasOwn(PROFILES, profile)) {
    throw Object.assign(
      new Error(`Local file tool scope could not be verified (unknown profile: ${profile})`),
      { code: 'LOCAL_TOOL_SCOPE_FAILED' },
    )
  }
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

  const listTool = defineTool({
    name: 'list_workspace',
    description: 'List workspace files and directories (at most 200 entries) using a path relative to the selected local workspace. Skips .git, node_modules, .state and .runtime-* directories and never follows symlinks.',
    parameters: {
      path: { type: 'string', description: 'Workspace-relative directory path; defaults to the workspace root (".")' },
      depth: { type: 'integer', description: 'Recursion depth from 1 to 3; defaults to 1' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                type: { type: 'string', required: true, enum: ['file', 'dir'] },
                size: { type: 'integer' },
              },
            },
          },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const path = args.path === undefined ? '.' : args.path
      const depth = args.depth === undefined ? 1 : args.depth
      if (!Number.isInteger(depth) || depth < 1 || depth > 3) {
        throw invalidArgs('list_workspace depth must be an integer from 1 to 3')
      }
      return await adapter.list(path, { depth })
    },
  })

  const searchTool = defineTool({
    name: 'search_workspace_text',
    description: 'Search UTF-8 text files in the selected local workspace for a literal query (1 to 200 characters). Returns at most 50 line matches from at most 200 files, skipping files over 256 KiB, binary files, ignored directories and symlinks.',
    parameters: {
      query: { type: 'string', required: true, description: 'Literal text to search for (1 to 200 characters).' },
      path: { type: 'string', description: 'Optional workspace-relative directory or file path to limit the search.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          matches: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                line: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
          },
          truncated: { type: 'boolean', required: true },
          scanned: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const query = args.query
      if (typeof query !== 'string' || query.length < 1 || query.length > 200) {
        throw invalidArgs('search_workspace_text query must be a string of 1 to 200 characters')
      }
      const path = args.path === undefined ? '' : args.path
      return await adapter.searchText(query, { path })
    },
  })

  if (profile === 'workspace') {
    agentCtx.tools.register(readTool)
    agentCtx.tools.register(writeTool)
  } else {
    agentCtx.tools.register(readTool)
    agentCtx.tools.register(listTool)
    agentCtx.tools.register(searchTool)
  }
  const effective = agentCtx.tools.getAll(agent)
  const names = effective.map((tool) => tool.name).sort()
  if (names.join(',') !== EXPECTED_EFFECTIVE[profile]) {
    throw Object.assign(
      new Error(`Local file tool scope could not be verified (visible: ${names.join(', ') || 'none'})`),
      { code: 'LOCAL_TOOL_SCOPE_FAILED' },
    )
  }
  return { tools: [...PROFILES[profile]] }
}
