import type { Readable } from 'node:stream'
import { SymphonyError, object, type Fields } from './core.js'
import { stopProcess, type startProcess } from './process.js'

const limit = 10 * 1024 * 1024

// A single read can contain both the turn response and the entire turn stream.
async function* frames(stream: Readable) {
  const parts: Buffer[] = []
  let length = 0
  function finish() {
    const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts, length)
    parts.length = 0
    length = 0
    return bytes.toString('utf8').trim()
  }
  for await (const chunk of stream) {
    const bytes = chunk as Buffer
    let offset = 0
    while (offset < bytes.length) {
      const next = bytes.indexOf(10, offset)
      const piece = bytes.subarray(offset, next === -1 ? bytes.length : next)
      length += piece.length
      if (length > limit) throw new SymphonyError('response_error', 'Protocol frame exceeds 10 MiB')
      if (piece.length) parts.push(piece)
      if (next === -1) break
      offset = next + 1
      if (!length) continue
      const line = finish()
      if (line) yield line
    }
  }
  if (length) {
    const line = finish()
    if (line) yield line
  }
}

export async function bounded<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
  ms: number,
  category: string,
): Promise<T> {
  signal.throwIfAborted()
  if (ms <= 0) throw new SymphonyError(category, 'App server timed out')
  let timer: NodeJS.Timeout | undefined
  let abort: (() => void) | undefined
  try {
    const expiry = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      timer = setTimeout(() => reject(new SymphonyError(category, 'App server timed out')), ms)
    })
    return await Promise.race([start(), expiry])
  } finally {
    clearTimeout(timer)
    if (abort) signal.removeEventListener('abort', abort)
  }
}

export class Transport {
  private readonly input
  private readonly cancel = new AbortController()
  readonly signal: AbortSignal
  constructor(
    private readonly child: ReturnType<typeof startProcess>,
    signal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([signal, this.cancel.signal])
    this.input = frames(child.stdout)
    child.stderr.resume()
    child.on('error', () =>
      this.cancel.abort(new SymphonyError('port_exit', 'Unable to launch the app server')),
    )
    child.stdin.on('error', () =>
      this.cancel.abort(new SymphonyError('port_exit', 'App server input closed')),
    )
  }

  send(message: Fields) {
    this.signal.throwIfAborted()
    if (!this.child.stdin.writable) throw new SymphonyError('port_exit', 'App server input closed')
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  async read(ms: number, category: string): Promise<Fields | null> {
    const frame = await bounded(() => this.input.next(), this.signal, ms, category)
    if (frame.done) {
      if (this.child.exitCode === 127)
        throw new SymphonyError('command_not_found', 'Check the app server command')
      throw new SymphonyError('port_exit', 'App server output closed')
    }
    try {
      const result: unknown = JSON.parse(frame.value)
      return object(result) ? result : null
    } catch {
      return null
    }
  }

  async close() {
    this.cancel.abort()
    await stopProcess(this.child)
  }
}
