import test from 'node:test'
import assert from 'node:assert/strict'
import {active, candidateId, filterRuns, filterStudies, validAccount} from '../web/src/BacktestsData.ts'

test('strategy links use the candidate ID, including for multi-digit revisions', () => {
  assert.equal(candidateId('g0c7@12'), 'g0c7')
  assert.equal(candidateId('g0c7'), 'g0c7')
  assert.equal(active('blocked'), true)
  assert.equal(active('validated'), false)
  assert.deepEqual(filterRuns({backtests:[]},'abc'), [])
})

test('native replay search includes source factors and polling stops at terminal states', () => {
  const replay = {action:'replay', status:'completed', task:'task', createdAt:1, researchEnd:'2019-01-01', config:{}} as const
  const studies = [{...replay, id:'replay', factors:['Alpha1']}, {...replay, id:'other'}]
  assert.deepEqual(filterStudies(studies, ' alpha1 '), [studies[0]])
  assert.equal(active('ready'), false)
  assert.equal(active('completed'), false)
  assert.equal(active('backtesting'), true)
})

test('native account performance requires a valid session report even when balances are present', () => {
  const report = {sessions: 1, latestBalance: '6000.00', invalidSessions: []}
  assert.equal(validAccount(report), true)
  assert.equal(validAccount(), false)
  assert.equal(validAccount({...report, sessions:0}), false)
  assert.equal(validAccount({...report, latestBalance:null}), false)
  assert.equal(validAccount({...report, invalidSessions:[{date:'2020-01-02', reasons:['open_at_close']}]}), false)
})
