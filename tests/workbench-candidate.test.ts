import assert from 'node:assert/strict'
import test from 'node:test'
import { comparisons, scoreSeries } from '../web/src/candidate.ts'
import { leaderMarks } from '../src/leader-marks.ts'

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

test('leader diagnostics keep phases separate and preserve missing marks, ties and zeros', () => {
  const marks = { decisions: 3, measured: 2, tiedDecisions: 1, meanMidpoint: 0, meanAskToBid: -0.001 }
  const a = { kind: 'candidate', id: 'a', direction: 1, topLongQuote: marks } as const
  const b = { kind: 'candidate', id: 'b', direction: -1, topLongBar: { decisions: 1, measured: 0, meanCloseToClose: null } } as const
  const discovery = { scope: {}, standalone: [a, b], comparisons: [] }
  const confirmed = { ...a, topLongQuote: { ...marks, measured: 3 } }
  const group = { evaluationMode: 'cross_sectional', discovery } as const
  const baseline = { ...b, kind: 'baseline' }
  const groups = [group, { ...group, confirmation: { ...discovery, standalone: [baseline, confirmed] } }]
  assert.deepEqual(leaderMarks(groups, a), { discovery: a, confirmation: confirmed })
  assert.deepEqual(leaderMarks(groups, b), { discovery: b, confirmation: undefined })
  assert.equal(leaderMarks(groups, { id: 'a', direction: -1 }).discovery, undefined)
  assert.deepEqual(leaderMarks(groups, { id: 'a' }), {})
})
