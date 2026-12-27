import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { Transport } from '../dist/transport.js'

function transport(chunks) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stderr: Readable.from([]),
    stdout: Readable.from(chunks),
  })
  return new Transport(child, new AbortController().signal)
}

test('reads a final JSON object at EOF across UTF-8 boundaries', async () => {
  const bytes = Buffer.from('{"id":1}\r\n\n{"name":"café"}')
  const split = bytes.indexOf(0xc3) + 1
  const io = transport([bytes.subarray(0, split), bytes.subarray(split)])
  assert.deepEqual(await io.read(5000, 'timeout'), { id: 1 })
  assert.deepEqual(await io.read(5000, 'timeout'), { name: 'café' })
  await assert.rejects(io.read(5000, 'timeout'), { category: 'port_exit' })
})

test('an expired read leaves the first frame available', async () => {
  const io = transport([Buffer.from('{"id":1}\n{"id":2}\n')])
  await assert.rejects(io.read(0, 'timeout'), { category: 'timeout' })
  assert.deepEqual(await io.read(5000, 'timeout'), { id: 1 })
  assert.deepEqual(await io.read(5000, 'timeout'), { id: 2 })
})
