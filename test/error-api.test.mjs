import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SymphonyError, isSymphonyError } from 'symphony-typescript/errors'
import { isSymphonyError as fromRoot } from 'symphony-typescript'

test('SymphonyError matches by class and category', () => {
  assert.equal(fromRoot, isSymphonyError)
  const error = new SymphonyError('invalid_workflow', 'Missing step')
  assert.equal(isSymphonyError(error, 'other'), false)
  assert.equal(isSymphonyError(error, 'other', 'invalid_workflow'), true)
  assert.ok(isSymphonyError(error, 'invalid_workflow'))
  assert.ok(isSymphonyError(error))
  assert.equal(isSymphonyError({ category: 'invalid_workflow' }), false)
  assert.equal(isSymphonyError(null), false)
})
