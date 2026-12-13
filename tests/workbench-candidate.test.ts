import assert from 'node:assert/strict'
import test from 'node:test'
import { comparisons, scoreSeries } from '../web/src/candidate.ts'

test('candidate preserves score direction, zero and missing metrics across phases', () => {
  const values = scoreSeries({
    scores: { ic: 0.04 }, rawScores: { ic: -0.04 }, selectionScores: { ic: 0 },
    confirmation: { status: 'failed', scores: { ic: null } },
  })
  assert.deepEqual(values.map(v => [v.key, v.discovery?.ic, v.confirmation?.ic]), [
    ['scores', 0.04, null], ['selectionScores', 0, undefined], ['rawScores', -0.04, undefined],
  ])
  assert.deepEqual(scoreSeries({}), [])
})

test('paired results stay with the candidate when final ranking includes earlier generations', () => {
  const pair = { candidateId: 'a', referenceId: 'price', referenceKind: 'control', status: 'better' } as const
  const discovery = { scope: {}, standalone: [], comparisons: [pair, { ...pair, candidateId: 'b' }] }
  const confirmed = { ...pair, status: 'no_gain' } as const
  const group = { evaluationMode: 'time_series', discovery } as const
  const result = comparisons([group, { ...group, confirmation: { ...discovery, comparisons: [confirmed] } }], 'a')
  assert.deepEqual([...result], [['price', { discovery: pair, confirmation: confirmed }]])
})
