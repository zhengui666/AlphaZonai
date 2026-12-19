import {test} from 'node:test'
import assert from 'node:assert/strict'
import {curveGeometry} from '../web/src/PerformanceCurve.ts'
import {reviewContext} from '../src/review-analysis.ts'
import {reviewSources} from '../web/src/review-sources.ts'

test('fee citations link every contributing report and leave ordinary references scoped to one', () => {
  const first = {id:'first',sessionId:'session',mode:'paper' as const,accountId:'A',strategyId:'trend',
    asOf:'2026-08-03T20:00:00Z',parameters:{'cost/bps':2},currencies:[],balances:[],fills:[],positions:[]}
  const context = reviewContext([first,{...first,id:'other',accountId:'B'},{...first,id:'second'}],'')
  const refs = [context.feeTotals[0].ref,context.reports[0].parameters[0].ref]
  const sources = reviewSources(refs,context)
  assert.deepEqual(sources.map(s => [s.id,s.kind,s.values]),[
    ['first','fee-total',[]],['second','fee-total',[]],['first','parameter',['cost/bps']],
  ])
})

test('PnL follows event time and preserves intrabucket peaks', () => {
  const point = (ms:number, pnl:number) => ({time:new Date(ms).toISOString(), pnl:String(pnl)})
  const graph = curveGeometry([point(10000,1),point(0,1),point(1,-4),point(2,6),point(3,1)])!
  assert.equal(graph.nearest(0.2),3)
  assert.equal(graph.nearest(0.9),4)
  assert.equal(graph.max,6)
  assert.match(graph.path,/ 200\.00L.* 0\.00L/)
  assert.equal(curveGeometry([]),null)
  assert.equal(curveGeometry([point(0,0)])!.y(0),0.5)
})
