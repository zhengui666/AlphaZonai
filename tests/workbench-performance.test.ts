import {test} from 'node:test'
import assert from 'node:assert/strict'
import {curveGeometry} from '../web/src/PerformanceCurve.ts'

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
