import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Orchestrator } from 'symphony-typescript'

test('Orchestrator forwards stop failures on disposal', async () => {
  const resource = Object.create(Orchestrator.prototype)
  const failure = new Error('Cleanup failed')
  let calls = 0
  resource.stop = async () => {
    calls++
    throw failure
  }
  await assert.rejects(resource[Symbol.asyncDispose](), (error) => error === failure)
  assert.equal(calls, 1)
})
