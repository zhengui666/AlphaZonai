import test from 'node:test'
import assert from 'node:assert/strict'
import {factorLibrary} from '../src/factor-library.ts'
import {lineage} from '../web/src/lineageLayout.ts'

test('lineage includes both crossover parents and descendants, excluding unrelated signals', () => {
  const base = {action:'generate',status:'ready',task:'task',createdAt:1,researchEnd:'2024-01-01',config:{}} as const
  const factors = factorLibrary([
    {...base,id:'d',generation:3,parents:['c']}, {...base,id:'c',generation:2,parents:['a','b']},
    {...base,id:'a'}, {...base,id:'b'}, {...base,id:'unrelated'},
  ])
  const {nodes} = lineage(factors, 'a')
  assert.deepEqual([...nodes.keys()], ['a','b','c','d'])
  assert.ok(nodes.get('a')!.y < nodes.get('b')!.y)
  assert.ok(nodes.get('c')!.x < nodes.get('d')!.x)
})
