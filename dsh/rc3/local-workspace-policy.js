// Local directory policy and descriptor-relative text I/O for local mode.
// This is a Linux workspace boundary, not an OS sandbox.
import * as fs from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

const MAX_BYTES = 1024 * 1024
const MAX_LIST_ENTRIES = 200
const MAX_SEARCH_MATCHES = 50
const MAX_SEARCH_FILES = 200
const MAX_SEARCH_FILE_BYTES = 256 * 1024
const SEARCH_BINARY_PROBE_BYTES = 8 * 1024
const MAX_SEARCH_LINE_CHARS = 300
const isIgnoredDirectory = (name) => name === '.git' || name === 'node_modules' || name === '.state' || name.startsWith('.runtime-')
const O = fs.constants

export class WorkspacePolicyError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WorkspacePolicyError'
    this.code = code
  }
}
const fail = (code, message) => { throw new WorkspacePolicyError(code, message) }
const inside = (p, parent) => p === parent || p.startsWith(parent + sep)
const overlaps = (a, b) => inside(a, b) || inside(b, a)
const real = (p) => fs.realpathSync.native(p)

function canonicalMaybeMissing(input) {
  let current = resolve(String(input))
  const tail = []
  while (!fs.existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return current
    tail.unshift(basename(current))
    current = parent
  }
  return join(real(current), ...tail)
}

function requireDirectory(path, code = 'LOCAL_WORKSPACE_REJECTED') {
  let canonical
  try { canonical = real(path) } catch { fail(code, 'Workspace must be an existing directory') }
  try { if (!fs.statSync(canonical).isDirectory()) fail(code, 'Workspace must be an existing directory') }
  catch (e) { if (e instanceof WorkspacePolicyError) throw e; fail(code, 'Workspace must be an existing directory') }
  return canonical
}

export function canonicalLocalPath(path) {
  return canonicalMaybeMissing(path)
}

export function workspacesOverlap(a, b) {
  return overlaps(canonicalMaybeMissing(a), canonicalMaybeMissing(b))
}

export function isDeepkodeLocalMode(env = process.env) {
  const raw = env.DEEPKODE_LOCAL_MODE
  if (raw === undefined || raw === '' || raw === '0') return false
  if (raw === '1') return true
  fail('LOCAL_MODE_CONFIG_INVALID', 'DEEPKODE_LOCAL_MODE must be 1 or 0')
}

export function localRootsFromEnv(env = process.env, delimiter = ':') {
  const raw = env.DEEPKODE_FS_ROOTS
  if (!raw || !raw.split(delimiter).map((x) => x.trim()).filter(Boolean).length) {
    fail('LOCAL_MODE_CONFIG_INVALID', 'DEEPKODE_FS_ROOTS must explicitly list allowed workspace roots in local mode')
  }
  return raw.split(delimiter).map((x) => x.trim()).filter(Boolean)
}

function parseRelative(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0')) {
    fail('LOCAL_WORKSPACE_REJECTED', 'Use a workspace-relative file path')
  }
  if (relativePath.startsWith('/') || relativePath.includes('\\')) {
    fail('LOCAL_WORKSPACE_REJECTED', 'Use a workspace-relative file path')
  }
  const parts = relativePath.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    fail('LOCAL_WORKSPACE_REJECTED', 'Use a workspace-relative file path')
  }
  return parts
}

function identityOf(stat) { return `${stat.dev}:${stat.ino}` }
function openDirectoryAt(parent, component, flags = O.O_RDONLY) {
  const fd = fs.openSync(`/proc/self/fd/${parent}/${component}`, flags | O.O_DIRECTORY | O.O_NOFOLLOW | O.O_CLOEXEC)
  const stat = fs.fstatSync(fd, { bigint: true })
  if (!stat.isDirectory()) {
    try { fs.closeSync(fd) } catch { /* already closed */ }
    fail('LOCAL_FILE_REJECTED', 'Directory expected in workspace')
  }
  return fd
}
function closeAll(fds) {
  for (const fd of fds.reverse()) {
    try { fs.closeSync(fd) } catch { /* best effort */ }
  }
}

export function createLocalWorkspacePolicy({ roots, protectedPaths } = {}) {
  if (!Array.isArray(roots) || roots.length === 0) fail('LOCAL_WORKSPACE_REJECTED', 'At least one allowed workspace root is required')
  const canonicalRoots = roots.map((root) => requireDirectory(root))
  const protectedSet = new Set()
  for (const value of protectedPaths ?? []) {
    const path = canonicalMaybeMissing(value)
    protectedSet.add(path)
    // A missing file inside an existing dedicated dot-directory: protect that directory.
    if (!fs.existsSync(resolve(String(value))) && fs.existsSync(dirname(resolve(String(value))))) {
      const parent = dirname(resolve(String(value)))
      if (basename(parent).startsWith('.')) protectedSet.add(canonicalMaybeMissing(parent))
    }
  }
  const protectedList = [...protectedSet].sort((a, b) => a.length - b.length)
  const protectedIdentities = new Set()
  for (const path of protectedList) {
    try { protectedIdentities.add(identityOf(fs.statSync(path, { bigint: true }))) } catch { /* absent path is protected lexically */ }
  }
  for (const root of canonicalRoots) {
    if (protectedList.some((protectedPath) => overlaps(root, protectedPath))) {
      fail('LOCAL_WORKSPACE_REJECTED', 'Workspace root contains a protected Deepkode path')
    }
    try {
      if (protectedIdentities.has(identityOf(fs.statSync(root, { bigint: true })))) {
        fail('LOCAL_WORKSPACE_REJECTED', 'Workspace root is a protected Deepkode path')
      }
    } catch (e) { if (e instanceof WorkspacePolicyError) throw e }
  }

  function assertWorkspace(candidate) {
    if (typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0')) {
      fail('LOCAL_WORKSPACE_REJECTED', 'A workspace path is required')
    }
    const canonical = requireDirectory(candidate, 'LOCAL_WORKSPACE_REJECTED')
    if (!canonicalRoots.some((root) => inside(canonical, root))) {
      fail('LOCAL_WORKSPACE_REJECTED', 'Workspace is outside the allowed local roots')
    }
    if (protectedList.some((protectedPath) => overlaps(canonical, protectedPath))) {
      fail('LOCAL_WORKSPACE_REJECTED', 'Deepkode cannot use its own source, runtime, state, or credentials as a workspace')
    }
    try {
      if (protectedIdentities.has(identityOf(fs.statSync(canonical, { bigint: true })))) {
        fail('LOCAL_WORKSPACE_REJECTED', 'Workspace is a protected Deepkode path')
      }
    } catch (e) { if (e instanceof WorkspacePolicyError) throw e }
    return canonical
  }

  function openWorkspace(candidate) {
    const canonical = assertWorkspace(candidate)
    let rootFd
    try {
      rootFd = fs.openSync(canonical, O.O_RDONLY | O.O_DIRECTORY | O.O_NOFOLLOW | O.O_CLOEXEC)
      const opened = fs.fstatSync(rootFd, { bigint: true })
      const named = fs.statSync(canonical, { bigint: true })
      if (!opened.isDirectory() || identityOf(opened) !== identityOf(named) || protectedIdentities.has(identityOf(opened))) {
        fail('LOCAL_WORKSPACE_REJECTED', 'Workspace changed before it could be opened')
      }
    } catch (e) {
      if (rootFd !== undefined) { try { fs.closeSync(rootFd) } catch { /* ignore */ } }
      if (e instanceof WorkspacePolicyError) throw e
      fail('LOCAL_WORKSPACE_REJECTED', 'Workspace could not be opened safely')
    }
    let closed = false
    const checkOpen = () => {
      if (closed) fail('LOCAL_WORKSPACE_CLOSED', 'Workspace handle is closed')
    }
    function descend(parts, createLeaf) {
      const fds = []
      let parent = rootFd
      try {
        for (const component of parts) {
          const fd = openDirectoryAt(parent, component)
          fds.push(fd)
          const stat = fs.fstatSync(fd, { bigint: true })
          if (protectedIdentities.has(identityOf(stat))) fail('LOCAL_WORKSPACE_REJECTED', 'Protected path reached through the workspace')
          parent = fd
        }
        return parent
      } catch (e) {
        closeAll(fds)
        if (e instanceof WorkspacePolicyError) throw e
        fail('LOCAL_FILE_REJECTED', 'Path is not accessible in this workspace')
      }
    }
    async function readText(relativePath) {
      checkOpen()
      const parts = parseRelative(relativePath)
      const leaf = parts.pop()
      const parents = []
      let fd
      try {
        let parent = rootFd
        for (const component of parts) {
          const d = openDirectoryAt(parent, component)
          parents.push(d)
          const st = fs.fstatSync(d, { bigint: true })
          if (protectedIdentities.has(identityOf(st))) fail('LOCAL_WORKSPACE_REJECTED', 'Protected path reached through the workspace')
          parent = d
        }
        fd = fs.openSync(`/proc/self/fd/${parent}/${leaf}`, O.O_RDONLY | O.O_NOFOLLOW | O.O_NONBLOCK | O.O_CLOEXEC)
        const before = fs.fstatSync(fd, { bigint: true })
        if (!before.isFile() || before.nlink !== 1n || protectedIdentities.has(identityOf(before))) {
          fail(before.isFile() && before.nlink !== 1n ? 'LOCAL_LINK_REJECTED' : 'LOCAL_FILE_REJECTED', 'Only unshared regular files are supported')
        }
        if (before.size > BigInt(MAX_BYTES)) fail('LOCAL_FILE_TOO_LARGE', 'File exceeds 1 MiB')
        const chunks = []
        let total = 0
        const chunk = Buffer.alloc(64 * 1024)
        for (;;) {
          const n = fs.readSync(fd, chunk, 0, chunk.length, null)
          if (!n) break
          total += n
          if (total > MAX_BYTES) fail('LOCAL_FILE_TOO_LARGE', 'File exceeds 1 MiB')
          chunks.push(Buffer.from(chunk.subarray(0, n)))
        }
        const after = fs.fstatSync(fd, { bigint: true })
        if (identityOf(after) !== identityOf(before) || after.nlink !== 1n || !after.isFile()) {
          fail('LOCAL_FILE_REJECTED', 'File changed while reading')
        }
        try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) }
        catch { fail('LOCAL_UTF8_INVALID', 'File is not valid UTF-8') }
      } catch (e) {
        if (e instanceof WorkspacePolicyError) throw e
        fail('LOCAL_FILE_REJECTED', 'File is not accessible in this workspace')
      } finally {
        if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
        closeAll(parents)
      }
    }
    async function writeText(relativePath, text) {
      checkOpen()
      if (typeof text !== 'string' || !text.isWellFormed()) fail('LOCAL_UTF8_INVALID', 'Content must be valid UTF-8 text')
      const bytes = Buffer.from(text, 'utf8')
      if (bytes.length > MAX_BYTES) fail('LOCAL_FILE_TOO_LARGE', 'Content exceeds 1 MiB')
      const parts = parseRelative(relativePath)
      const leaf = parts.pop()
      const parents = []
      let fd
      let operation = 'modified'
      try {
        let parent = rootFd
        for (const component of parts) {
          const d = openDirectoryAt(parent, component)
          parents.push(d)
          const st = fs.fstatSync(d, { bigint: true })
          if (protectedIdentities.has(identityOf(st))) fail('LOCAL_WORKSPACE_REJECTED', 'Protected path reached through the workspace')
          parent = d
        }
        const target = `/proc/self/fd/${parent}/${leaf}`
        try {
          fd = fs.openSync(target, O.O_WRONLY | O.O_NOFOLLOW | O.O_NONBLOCK | O.O_CLOEXEC)
        } catch (e) {
          if (e?.code !== 'ENOENT') throw e
          fd = fs.openSync(target, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_NOFOLLOW | O.O_NONBLOCK | O.O_CLOEXEC, 0o600)
          operation = 'created'
        }
        const before = fs.fstatSync(fd, { bigint: true })
        if (!before.isFile() || before.nlink !== 1n || protectedIdentities.has(identityOf(before))) {
          fail(before.isFile() && before.nlink !== 1n ? 'LOCAL_LINK_REJECTED' : 'LOCAL_FILE_REJECTED', 'Only unshared regular files up to 1 MiB are supported')
        }
        fs.ftruncateSync(fd, 0)
        let written = 0
        while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written, written)
        const after = fs.fstatSync(fd, { bigint: true })
        if (identityOf(after) !== identityOf(before) || after.nlink !== 1n || !after.isFile() || after.size > BigInt(MAX_BYTES)) {
          fail('LOCAL_FILE_REJECTED', 'File changed while writing')
        }
        return { operation }
      } catch (e) {
        if (e instanceof WorkspacePolicyError) throw e
        fail('LOCAL_FILE_REJECTED', 'File cannot be written safely in this workspace')
      } finally {
        if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
        closeAll(parents)
      }
    }
    function workspaceParts(relativePath, { rootAllowed = false } = {}) {
      if (rootAllowed && (relativePath === undefined || relativePath === '' || relativePath === '.')) return []
      return parseRelative(relativePath)
    }
    function openDirectoryParts(parts) {
      const fds = []
      try {
        let parent = rootFd
        for (const component of parts) {
          const fd = openDirectoryAt(parent, component)
          fds.push(fd)
          const stat = fs.fstatSync(fd, { bigint: true })
          if (protectedIdentities.has(identityOf(stat))) fail('LOCAL_WORKSPACE_REJECTED', 'Protected path reached through the workspace')
          parent = fd
        }
        return { parent, fds }
      } catch (e) {
        closeAll(fds)
        if (e instanceof WorkspacePolicyError) throw e
        fail('LOCAL_FILE_REJECTED', 'Path is not accessible in this workspace')
      }
    }
    function openRegularFileAt(parent, component) {
      let fd
      try {
        fd = fs.openSync(`/proc/self/fd/${parent}/${component}`, O.O_RDONLY | O.O_NOFOLLOW | O.O_NONBLOCK | O.O_CLOEXEC)
        const stat = fs.fstatSync(fd, { bigint: true })
        if (!stat.isFile()) fail('LOCAL_FILE_REJECTED', 'File is not accessible in this workspace')
        if (stat.nlink !== 1n) fail('LOCAL_LINK_REJECTED', 'Only unshared regular files are supported')
        if (protectedIdentities.has(identityOf(stat))) fail('LOCAL_WORKSPACE_REJECTED', 'Protected path reached through the workspace')
        return { fd, stat }
      } catch (e) {
        if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
        if (e instanceof WorkspacePolicyError) throw e
        fail('LOCAL_FILE_REJECTED', 'File is not accessible in this workspace')
      }
    }
    function walkList(dirFd, prefix, remainingDepth, state) {
      if (state.truncated) return
      let dirents
      try { dirents = fs.readdirSync(`/proc/self/fd/${dirFd}`, { encoding: 'utf8', withFileTypes: true }) }
      catch { return }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const dirent of dirents) {
        if (state.truncated) return
        const name = dirent.name
        if (dirent.isSymbolicLink()) continue
        const relative = prefix ? `${prefix}/${name}` : name
        if (dirent.isDirectory()) {
          if (isIgnoredDirectory(name)) continue
          let childFd
          try { childFd = openDirectoryAt(dirFd, name) } catch { continue }
          try {
            const stat = fs.fstatSync(childFd, { bigint: true })
            if (protectedIdentities.has(identityOf(stat))) continue
            if (state.entries.length >= MAX_LIST_ENTRIES) { state.truncated = true; return }
            state.entries.push({ path: relative, type: 'dir' })
            if (remainingDepth > 1) walkList(childFd, relative, remainingDepth - 1, state)
          } finally {
            try { fs.closeSync(childFd) } catch { /* ignore */ }
          }
          continue
        }
        if (!dirent.isFile()) continue
        let opened
        try { opened = openRegularFileAt(dirFd, name) } catch { continue }
        try {
          if (state.entries.length >= MAX_LIST_ENTRIES) { state.truncated = true; return }
          state.entries.push({ path: relative, type: 'file', size: Number(opened.stat.size) })
        } finally {
          try { fs.closeSync(opened.fd) } catch { /* ignore */ }
        }
      }
    }
    function readSearchFile(fd, before, relativePath, state) {
      state.scanned += 1
      if (before.size > BigInt(MAX_SEARCH_FILE_BYTES)) return
      const chunks = []
      let total = 0
      const chunk = Buffer.alloc(64 * 1024)
      for (;;) {
        const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, MAX_SEARCH_FILE_BYTES + 1 - total), null)
        if (!n) break
        total += n
        if (total > MAX_SEARCH_FILE_BYTES) return
        chunks.push(Buffer.from(chunk.subarray(0, n)))
      }
      const after = fs.fstatSync(fd, { bigint: true })
      if (identityOf(after) !== identityOf(before) || after.nlink !== 1n || !after.isFile()) return
      const buffer = Buffer.concat(chunks)
      if (buffer.subarray(0, SEARCH_BINARY_PROBE_BYTES).includes(0)) return
      const text = new TextDecoder('utf-8').decode(buffer)
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes(state.query)) continue
        if (state.matches.length >= MAX_SEARCH_MATCHES) { state.truncated = true; return }
        let lineText = lines[i].trim()
        if (lineText.length > MAX_SEARCH_LINE_CHARS) lineText = lineText.slice(0, MAX_SEARCH_LINE_CHARS)
        state.matches.push({ path: relativePath, line: i + 1, text: lineText })
      }
    }
    function walkSearch(dirFd, prefix, state) {
      if (state.truncated) return
      let dirents
      try { dirents = fs.readdirSync(`/proc/self/fd/${dirFd}`, { encoding: 'utf8', withFileTypes: true }) }
      catch { return }
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const dirent of dirents) {
        if (state.truncated) return
        const name = dirent.name
        if (dirent.isSymbolicLink()) continue
        const relative = prefix ? `${prefix}/${name}` : name
        if (dirent.isDirectory()) {
          if (isIgnoredDirectory(name)) continue
          let childFd
          try { childFd = openDirectoryAt(dirFd, name) } catch { continue }
          try {
            const stat = fs.fstatSync(childFd, { bigint: true })
            if (protectedIdentities.has(identityOf(stat))) continue
            walkSearch(childFd, relative, state)
          } finally {
            try { fs.closeSync(childFd) } catch { /* ignore */ }
          }
          continue
        }
        if (!dirent.isFile()) continue
        if (state.scanned >= MAX_SEARCH_FILES) { state.truncated = true; return }
        let opened
        try { opened = openRegularFileAt(dirFd, name) } catch { continue }
        try { readSearchFile(opened.fd, opened.stat, relative, state) }
        finally { try { fs.closeSync(opened.fd) } catch { /* ignore */ } }
      }
    }
    async function list(relativePath = '.', { depth = 1 } = {}) {
      checkOpen()
      if (!Number.isInteger(depth) || depth < 1 || depth > 3) fail('LOCAL_FILE_REJECTED', 'depth must be an integer from 1 to 3')
      const parts = workspaceParts(relativePath, { rootAllowed: true })
      const { parent, fds } = openDirectoryParts(parts)
      const state = { entries: [], truncated: false }
      try {
        walkList(parent, parts.join('/'), depth, state)
        return { entries: state.entries, truncated: state.truncated }
      } finally {
        closeAll(fds)
      }
    }
    async function searchText(query, { path = '' } = {}) {
      checkOpen()
      if (typeof query !== 'string' || query.length < 1 || query.length > 200) {
        fail('LOCAL_FILE_REJECTED', 'query must be a string of 1 to 200 characters')
      }
      const parts = workspaceParts(path, { rootAllowed: true })
      const state = { query, matches: [], scanned: 0, truncated: false }
      if (parts.length === 0) {
        walkSearch(rootFd, '', state)
        return { matches: state.matches, truncated: state.truncated, scanned: state.scanned }
      }
      const parentParts = parts.slice(0, -1)
      const leaf = parts[parts.length - 1]
      const { parent, fds } = openDirectoryParts(parentParts)
      try {
        let dirFd
        try { dirFd = openDirectoryAt(parent, leaf) } catch { /* not a directory; try a file */ }
        if (dirFd !== undefined) {
          try {
            const stat = fs.fstatSync(dirFd, { bigint: true })
            if (protectedIdentities.has(identityOf(stat))) fail('LOCAL_WORKSPACE_REJECTED', 'Protected path reached through the workspace')
            walkSearch(dirFd, parts.join('/'), state)
          } finally {
            try { fs.closeSync(dirFd) } catch { /* ignore */ }
          }
        } else {
          if (state.scanned >= MAX_SEARCH_FILES) state.truncated = true
          const opened = openRegularFileAt(parent, leaf)
          try { readSearchFile(opened.fd, opened.stat, parts.join('/'), state) }
          finally { try { fs.closeSync(opened.fd) } catch { /* ignore */ } }
        }
        return { matches: state.matches, truncated: state.truncated, scanned: state.scanned }
      } finally {
        closeAll(fds)
      }
    }
    function close() {
      if (closed) return
      closed = true
      try { fs.closeSync(rootFd) } catch { /* ignore */ }
    }
    return { readText, writeText, list, searchText, close }
  }
  return { assertWorkspace, openWorkspace, roots: canonicalRoots, protectedPaths: protectedList }
}
