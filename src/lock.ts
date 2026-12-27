import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { SymphonyError } from './core.js'

const locks = new Map<string, number>()

// Keep the same open file description in hooks and workers. An orphan still writing
// to a workspace retains the lock even if the scheduler is killed.
export function inheritedLock(root: string) {
  const fd = locks.get(root)
  return fd === undefined ? [] : [fd]
}

export function lockRoot(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (realpathSync(root) !== root)
    throw new SymphonyError('invalid_workspace_cwd', 'Use a canonical workspace root')
  // A plus sign cannot occur in a normalized workspace name.
  const fd = openSync(
    join(root, '.symphony+lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  )
  try {
    if (!fstatSync(fd).isFile())
      throw new SymphonyError('workspace_lock_failed', 'Expected a regular lock file')
    const lock = spawnSync('flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] })
    if (lock.status === 1)
      throw new SymphonyError('workspace_busy', 'Another process owns this workspace root')
    if (lock.status !== 0)
      throw new SymphonyError('workspace_lock_failed', 'Check util-linux flock and the workspace filesystem')
    locks.set(root, fd)
    return () => {
      if (locks.get(root) !== fd) return
      locks.delete(root)
      closeSync(fd)
    }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}
