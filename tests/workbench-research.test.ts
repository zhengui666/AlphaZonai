import { test } from 'node:test'
import assert from 'node:assert/strict'
import { candidates, filterCandidates, initialFilters, rankIC, reportLabels } from '../web/src/research.ts'

test('research reports pair each target with its own label count, including zero', () => {
  const coverage = { labelRows: 90, decisionLabelRows: 0, targetField: 'mid',
    labelStats: { cross_sectional: { targetField: 'quote.ask_to_bid', validRows: 0 } } }
  const panel = { panel: true, rows: 0, target: 'quote.ask_to_bid' }
  const native = { panel: false, rows: 90, target: 'mid' }
  assert.deepEqual(reportLabels(coverage, 'cross_sectional'), [panel])
  assert.deepEqual(reportLabels(coverage, 'time_series'), [native])
  assert.deepEqual(reportLabels(coverage), [native, panel])
  assert.deepEqual(reportLabels({ labelRows: 90, decisionLabelRows: 7 }, 'cross_sectional'),
    [{ panel: true, rows: 7, target: undefined }])
})

test('finalists retain their original generation and follow the run-wide shortlist', () => {
  const base = { parents: [], operation: 'seed', role: 'Liquidity', mode: '', revisions: [], reviews: [] }
  const rows = candidates({
    generations: [
      { index: 0, exploratory: true, elites: [], parents: ['0.1'], reasons: {}, rows: [
        { ...base, id: '0.1', scores: { rank_ic: 0.1 }, selectionScores: { rank_ic: 0 } },
        { ...base, id: '0.2', failure: 'DUPLICATE_DESIGN' },
      ] },
      { index: 1, exploratory: false, elites: ['0.1'], parents: [], reasons: { '1.1': 'CONFIRMATION_FAILED' }, rows: [
        { ...base, id: '1.1', scores: { rank_ic: -0.02 } },
      ] },
    ],
    confirmationShortlist: [{ id: '1.1' }, { id: '0.1' }],
  })
  assert.equal(rankIC(rows[0].row), 0)
  assert.equal(rows[0].generation, 0)
  assert.equal(rows[0].elite, true)
  assert.equal(rows[2].reason, 'CONFIRMATION_FAILED')
  assert.deepEqual(filterCandidates(rows, { ...initialFilters, status: 'shortlist' }).map(e => e.row.id), ['1.1', '0.1'])
  assert.deepEqual(filterCandidates(rows, { ...initialFilters, generation: '0', search: 'duplicate' }).map(e => e.row.id), ['0.2'])
  assert.deepEqual(filterCandidates(rows, { ...initialFilters, sort: 'rank' }).map(e => e.row.id), ['0.1', '1.1', '0.2'])
})
