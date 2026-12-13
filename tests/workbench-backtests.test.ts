import test from 'node:test'
import assert from 'node:assert/strict'
import {active, candidateId, filterRuns} from '../web/src/BacktestsData.ts'

test('strategy links use the candidate ID, including for multi-digit revisions', () => {
  assert.equal(candidateId('g0c7@12'), 'g0c7')
  assert.equal(candidateId('g0c7'), 'g0c7')
  assert.equal(active('blocked'), true)
  assert.equal(active('validated'), false)
  assert.deepEqual(filterRuns({backtests:[]},'abc'), [])
})
