import { createHash } from 'node:crypto'
import { lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import {
  SymphonyError,
  issueFields,
  nonblank,
  reason,
  safeLog,
  type Issue,
  type Log,
  type Tracker,
} from './core.js'
import type { Workflow } from './workflow.js'
import { startProcess, stopProcess } from './process.js'

function unsafe(): never {
  throw new SymphonyError(
    'invalid_workspace_cwd',
    'Expected a real, direct child directory of the workspace root',
  )
}

export function workspaceKey(identifier: string): string {
  if (!nonblank(identifier) || identifier === '.' || identifier === '..') unsafe()
  const safe = identifier.replace(/[^A-Za-z0-9._-]/gu, '_')
  if (safe === identifier) return identifier
  return safe + '-' + createHash('sha256').update(identifier).digest('hex').slice(0, 20)
}

export function workspacePath(root: string, identifier: string): string {
  if (!isAbsolute(root) || resolve(root) !== root || parse(root).root === root) unsafe()
  const path = join(root, workspaceKey(identifier))
  if (dirname(path) !== root) unsafe()
  return path
}

export async function validateWorkspace(root: string, identifier: string, cwd: string) {
  if (cwd !== workspacePath(root, identifier)) unsafe()
  const [rootInfo, info, realRoot, realCwd] = await Promise.all([
    lstat(root),
    lstat(cwd),
    realpath(root),
    realpath(cwd),
  ])
  if (!rootInfo.isDirectory() || !info.isDirectory() || realRoot !== root || realCwd !== cwd) unsafe()
}

type Hook = 'after_create' | 'before_run' | 'after_run' | 'before_remove'

export class Workspace {
  readonly path: string
  readonly root: string
  private readonly log: Log
  constructor(
    readonly issue: Issue,
    private readonly workflow: Workflow,
    private readonly tracker: Tracker,
    log?: Log,
  ) {
    this.root = workflow.root
    this.path = workspacePath(this.root, issue.identifier)
    this.log = safeLog(log)
  }

  async prepare(signal?: AbortSignal) {
    signal?.throwIfAborted()
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if ((await realpath(this.root)) !== this.root) unsafe()
    let created = true
    try {
      await mkdir(this.path, { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      created = false
    }
    await this.validate()
    if (created) {
      try {
        await this.hook('after_create', signal)
        await this.validate()
      } catch (e) {
        // A failed clone must run again on retry. Only discard a fresh, validated directory.
        await this.discard().catch((error) =>
          this.log('warn', 'rollback_failed', { ...issueFields(this.issue), reason: reason(error) }),
        )
        throw e
      }
    }
    return { path: this.path, workspace_key: workspaceKey(this.issue.identifier), created_now: created }
  }

  validate() {
    return validateWorkspace(this.root, this.issue.identifier, this.path)
  }

  async hook(name: Hook, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const script = this.workflow.hooks[name]
    if (!script) return
    const fields = { ...issueFields(this.issue), hook: name }
    try {
      await this.validate()
      signal?.throwIfAborted()
      this.log('info', 'hook_started', fields)
      const child = startProcess(script, this.path, this.tracker)
      child.stdin.on('error', () => {}).end()
      child.stdout.resume()
      child.stderr.resume()
      try {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal?.reason)
          const timer = setTimeout(
            () => reject(new SymphonyError('hook_timeout', name + ' exceeded its timeout')),
            this.workflow.hooks.timeoutMs,
          )
          signal?.addEventListener('abort', abort, { once: true })
          child.once('error', () => reject(new SymphonyError('hook_failed', name + ' could not start')))
          child.once('close', (code) => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', abort)
            if (code === 0) resolve()
            else reject(new SymphonyError('hook_failed', name + ' exited with ' + String(code)))
          })
        })
        this.log('info', 'hook_completed', fields)
      } finally {
        await stopProcess(child)
      }
    } catch (e) {
      this.log('warn', 'hook_failed', { ...fields, reason: reason(e) })
      if (name === 'after_create' || name === 'before_run') throw e
    }
  }

  private async discard() {
    await this.validate()
    await rm(this.path, { recursive: true, force: true })
  }
  async remove() {
    try {
      await this.validate()
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
      throw e
    }
    await this.hook('before_remove')
    await this.discard()
    this.log('info', 'workspace_removed', issueFields(this.issue))
  }
}

export type { Hook as WorkspaceHook }
