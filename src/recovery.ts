import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { SymphonyError, nonblank, object, type Issue } from './core.js'
import { workspaceKey } from './workspace.js'

export interface Claim {
  id: string
  identifier: string
  status: 'running' | 'retry' | 'continuation' | 'blocked'
  attempt: number
  at: number
}

function valid(value: unknown): value is Claim {
  if (!object(value) || !nonblank(value.id) || !nonblank(value.identifier)) return false
  workspaceKey(value.identifier)
  return (
    ['running', 'retry', 'continuation', 'blocked'].some((s) => s === value.status) &&
    typeof value.attempt === 'number' &&
    Number.isSafeInteger(value.attempt) &&
    value.attempt >= 0 &&
    typeof value.at === 'number' &&
    Number.isSafeInteger(value.at) &&
    value.at > 0 &&
    value.at <= 8.64e15
  )
}

function read(path: string): Claim[] {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (fstatSync(fd).isFile()) {
      const data: unknown = JSON.parse(readFileSync(fd, 'utf8'))
      if (
        object(data) &&
        data.version === 1 &&
        Array.isArray(data.claims) &&
        data.claims.every(valid) &&
        new Set(data.claims.map((row) => row.id)).size === data.claims.length
      )
        return data.claims
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  throw new SymphonyError('recovery_invalid', 'Check the workspace recovery file before restarting')
}

// Only transitions change this small file. A crash leaves either the old or the new set of claims.
export class Journal {
  readonly #path: string
  readonly #claims = new Map<string, Claim>()
  constructor(
    private readonly root: string,
    scope: string,
  ) {
    const key = createHash('sha256').update(scope).digest('hex')
    this.#path = join(root, '.symphony+' + key + '.json')
    for (const claim of read(this.#path)) this.#claims.set(claim.id, claim)
  }
  entries() {
    return [...this.#claims.values()]
  }
  save(issue: Issue, status: Claim['status'], attempt: number, at: number) {
    const { id, identifier } = issue
    this.#claims.set(id, { id, identifier, status, attempt, at })
    this.#commit()
  }
  release(id: string) {
    if (this.#claims.delete(id)) this.#commit()
  }
  #commit() {
    const temp = this.#path + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, claims: this.entries() }), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      renameSync(temp, this.#path)
      const directory = openSync(this.root, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        fsyncSync(directory)
      } finally {
        closeSync(directory)
      }
    } catch {
      try {
        unlinkSync(temp)
      } catch {
        /* A completed rename leaves no temporary file. */
      }
      throw new SymphonyError('recovery_write_failed', 'Check free space and workspace permissions')
    }
  }
}
