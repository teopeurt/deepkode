// Fail-closed checks for the local card tool scope (no real provider or filesystem).
import assert from 'node:assert/strict';
import test from 'node:test';
import { mountLocalFileTools } from '../rc3/local-file-tools.js';

function harness({ ignoreRestriction = false, restrictThrows = false, inherited = ['bash', 'read'] } = {}) {
  const visible = inherited.map((name) => ({ name }));
  const registered = [];
  const tools = {
    getAll(scope) {
      assert.equal(scope, agentScope, 'the real agent scope key must be supplied when reading effective tools');
      return [...visible];
    },
    restrict({ deny }) {
      if (restrictThrows) throw new Error('restriction unavailable');
      if (!ignoreRestriction) {
        for (const name of deny) {
          const at = visible.findIndex((tool) => tool.name === name);
          if (at >= 0) visible.splice(at, 1);
        }
      }
      return () => {};
    },
    register(tool) {
      registered.push(tool.name);
      visible.push(tool);
    },
  };
  return { agentCtx: { tools }, registered, visible };
}

const adapter = { readText: async () => '', writeText: async () => ({ operation: 'created' }), close() {} };
const runs = { assertWriter() {}, recordChange() {} };
const agentScope = { id: 'test-agent-scope' };
const options = { sid: 'sid', workspace: '/tmp/unused', runs, agent: agentScope };

test('exposes exactly the two scoped text tools after denying inherited tools', () => {
  const h = harness();
  const result = mountLocalFileTools(h.agentCtx, adapter, options);
  assert.deepEqual(result.tools, ['read_workspace_text', 'write_workspace_text']);
  assert.deepEqual(h.visible.map((tool) => tool.name).sort(), ['read_workspace_text', 'write_workspace_text']);
  assert.deepEqual(h.registered, ['read_workspace_text', 'write_workspace_text']);
});

test('fails closed when the registry cannot enumerate or restrict inherited tools', () => {
  const h = harness({ ignoreRestriction: true });
  assert.throws(
    () => mountLocalFileTools(h.agentCtx, adapter, options),
    (e) => e.code === 'LOCAL_TOOL_SCOPE_FAILED' && /Local file tool scope could not be verified/.test(e.message),
  );
});

test('fails closed when restriction throws and exposes no tools to the model', () => {
  const h = harness({ restrictThrows: true });
  assert.throws(() => mountLocalFileTools(h.agentCtx, adapter, options), /restriction unavailable/);
  assert.deepEqual(h.registered, []);
});

test('fails closed when the registry cannot be read', () => {
  const agentCtx = {
    tools: {
      getAll() { throw new Error('registry unavailable'); },
      restrict() { throw new Error('must not reach restrict'); },
      register() { throw new Error('must not reach register'); },
    },
  };
  assert.throws(() => mountLocalFileTools(agentCtx, adapter, options), /registry unavailable/);
});
