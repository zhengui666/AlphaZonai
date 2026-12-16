import test from 'node:test';
import assert from 'node:assert/strict';
import {factorLibrary} from '../src/factor-library.ts';

test('the library links ready generations and shared replays without changing saved records',()=>{
  const root={id:'a',action:'generate',status:'ready',task:'task',createdAt:1,researchEnd:'2024-01-01',config:{}} as const;
  const [child,parent]=factorLibrary([
    {...root,id:'both',action:'replay',status:'completed',factors:['a','b']},
    {...root,id:'b',generation:2,parents:['a']},root,{...root,id:'bad',status:'failed',parents:['a']},
  ]);
  assert.deepEqual(parent,{...root,operator:'seed',generation:1,parents:[],feedback:[],children:['b'],replays:['both']});
  assert.equal(child.operator,'mutate');
  assert.deepEqual(child.replays,['both']);
});
