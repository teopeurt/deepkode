// Existing session logs store absolute worktree paths; recognize both layouts
// without moving any worktrees or treating one as a new project during replay.
const worktreeRoots = new Set(['.deepkode', '.helmsman'])

export function isTaskWorktreePath(path) {
  if (typeof path !== 'string') return false
  const parts = path.split(/[\\/]+/)
  return parts.some((part, index) => worktreeRoots.has(part) && parts[index + 1] === 'worktrees')
}
