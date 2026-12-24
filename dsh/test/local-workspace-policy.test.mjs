import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, readFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalWorkspacePolicy, WorkspacePolicyError, workspacesOverlap, isDeepkodeLocalMode, localRootsFromEnv } from '../rc3/local-workspace-policy.js'

const root = mkdtempSync(join(tmpdir(), 'deepkode-local-policy-'))
const allowed = join(root, 'allowed')
const workspace = join(allowed, 'project')
const protectedDir = join(root, 'protected')
const secret = join(protectedDir, 'secret.txt')
mkdirSync(workspace, { recursive: true })
mkdirSync(protectedDir)
writeFileSync(secret, 'PROTECTED-SECRET-BYTES\n')
after(() => fs.rmSync(root, { recursive: true, force: true }))

function policy(extra = []) {
  return createLocalWorkspacePolicy({ roots: [allowed], protectedPaths: [protectedDir, ...extra] })
}
async function unchanged(ws, action) {
  const before = readFileSync(secret)
  await assert.rejects(action)
  assert.deepEqual(readFileSync(secret), before)
}
function assertCode(code) {
  return (error) => error instanceof WorkspacePolicyError && error.code === code
}

test('mode config is explicit and roots must be explicit', () => {
  assert.equal(isDeepkodeLocalMode({}), false)
  assert.equal(isDeepkodeLocalMode({ DEEPKODE_LOCAL_MODE: '0' }), false)
  assert.equal(isDeepkodeLocalMode({ DEEPKODE_LOCAL_MODE: '1' }), true)
  assert.throws(() => isDeepkodeLocalMode({ DEEPKODE_LOCAL_MODE: 'true' }), assertCode('LOCAL_MODE_CONFIG_INVALID'))
  assert.throws(() => localRootsFromEnv({}), assertCode('LOCAL_MODE_CONFIG_INVALID'))
  assert.deepEqual(localRootsFromEnv({ DEEPKODE_FS_ROOTS: `${allowed}:${workspace}` }), [allowed, workspace])
})

test('positive control and overlap checks use canonical workspace paths', async () => {
  const p = policy()
  const ws = p.openWorkspace(workspace)
  await assert.rejects(ws.readText('notes.txt'), assertCode('LOCAL_FILE_REJECTED'))
  assert.deepEqual(await ws.writeText('notes.txt', 'hello\n'), { operation: 'created' })
  assert.equal(await ws.readText('notes.txt'), 'hello\n')
  assert.deepEqual(await ws.writeText('notes.txt', 'hello again\n'), { operation: 'modified' })
  assert.equal(await ws.readText('notes.txt'), 'hello again\n')
  assert.ok(workspacesOverlap(workspace, join(workspace, 'nested')))
  assert.ok(!workspacesOverlap(workspace, join(allowed, 'sibling')))
  assert.equal(p.assertWorkspace(workspace), fs.realpathSync(workspace))
  ws.close()
  await assert.rejects(ws.readText('notes.txt'), assertCode('LOCAL_WORKSPACE_CLOSED'))
})

test('protected paths, nested targets and enclosing roots are rejected', async () => {
  const p = policy([secret, join(root, '.missing-state', 'auth.json')])
  for (const candidate of [protectedDir, secret, join(protectedDir, 'nested'), root]) {
    assert.throws(() => p.assertWorkspace(candidate), assertCode('LOCAL_WORKSPACE_REJECTED'))
  }
  assert.throws(() => p.openWorkspace(protectedDir), assertCode('LOCAL_WORKSPACE_REJECTED'))
  assert.throws(() => p.assertWorkspace(join(root, '.missing-state')), assertCode('LOCAL_WORKSPACE_REJECTED'))
  const outside = join(root, 'outside')
  mkdirSync(outside)
  assert.throws(() => p.assertWorkspace(outside), assertCode('LOCAL_WORKSPACE_REJECTED'))
  assert.throws(() => createLocalWorkspacePolicy({ roots: [root], protectedPaths: [protectedDir] }), assertCode('LOCAL_WORKSPACE_REJECTED'))
})

test('absolute paths, traversal and invalid input never escape', async () => {
  const ws = policy().openWorkspace(workspace)
  for (const path of ['/etc/passwd', '..', '../protected/secret.txt', 'sub/../../protected/secret.txt', 'a\\b', '', 'sub//x', './notes.txt', 'sub/\0x']) {
    await unchanged(ws, () => ws.writeText(path, 'owned'))
    await assert.rejects(ws.readText(path), (e) => e instanceof WorkspacePolicyError)
  }
  await unchanged(ws, () => ws.writeText('too-big', 'x'.repeat(1024 * 1024 + 1)))
  await unchanged(ws, () => ws.writeText('bad-surrogate', '\ud800'))
  writeFileSync(join(workspace, 'too-big'), Buffer.alloc(1024 * 1024 + 1))
  await assert.rejects(ws.readText('too-big'), (e) => e.code === 'LOCAL_FILE_TOO_LARGE')
  fs.unlinkSync(join(workspace, 'too-big'))
  ws.close()
})

test('symlink aliases are refused for read and write, including a missing leaf under a linked parent', async () => {
  const ws = policy().openWorkspace(workspace)
  symlinkSync(secret, join(workspace, 'alias.txt'))
  symlinkSync(protectedDir, join(workspace, 'linked'))
  await unchanged(ws, () => ws.writeText('alias.txt', 'owned'))
  await assert.rejects(ws.readText('alias.txt'), assertCode('LOCAL_FILE_REJECTED'))
  await unchanged(ws, () => ws.writeText('linked/new.txt', 'owned'))
  await assert.rejects(ws.readText('linked/secret.txt'), assertCode('LOCAL_FILE_REJECTED'))
  fs.unlinkSync(join(workspace, 'alias.txt'))
  fs.unlinkSync(join(workspace, 'linked'))
  ws.close()
})

test('hard links, directories and nonregular files are refused', async () => {
  const ws = policy().openWorkspace(workspace)
  mkdirSync(join(workspace, 'folder'))
  linkSync(secret, join(workspace, 'hardlink.txt'))
  await unchanged(ws, () => ws.writeText('hardlink.txt', 'owned'))
  await assert.rejects(ws.readText('hardlink.txt'), (e) => e.code === 'LOCAL_LINK_REJECTED')
  await assert.rejects(ws.readText('folder'), (e) => e.code === 'LOCAL_FILE_REJECTED')
  await assert.rejects(ws.writeText('folder', 'x'), (e) => e.code === 'LOCAL_FILE_REJECTED')
  fs.unlinkSync(join(workspace, 'hardlink.txt'))
  ws.close()
})

test('held directory descriptor is not redirected by replacing parent paths', async () => {
  const ws = policy().openWorkspace(workspace)
  await ws.writeText('notes.txt', 'first\n')
  const moved = join(allowed, 'moved-project')
  renameSync(workspace, moved)
  symlinkSync(protectedDir, workspace)
  assert.deepEqual(await ws.writeText('notes.txt', 'second\n'), { operation: 'modified' })
  assert.equal(readFileSync(join(moved, 'notes.txt'), 'utf8'), 'second\n')
  assert.equal(readFileSync(secret, 'utf8'), 'PROTECTED-SECRET-BYTES\n')
  assert.deepEqual(await ws.writeText('created.txt', 'new\n'), { operation: 'created' })
  assert.equal(readFileSync(join(moved, 'created.txt'), 'utf8'), 'new\n')
  assert.equal(fs.existsSync(join(protectedDir, 'created.txt')), false)
  fs.unlinkSync(workspace)
  renameSync(moved, workspace)
  ws.close()
})
