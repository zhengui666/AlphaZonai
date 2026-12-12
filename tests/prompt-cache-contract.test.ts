import assert from 'node:assert/strict';
import {test} from 'node:test';
import {promotionPrompt} from '../src/candidate-prompts.ts';

test('independent promotion review keeps instructions before changing candidate content',()=>{
  const prompt=(code:string)=>promotionPrompt('Research context',{code} as Parameters<typeof promotionPrompt>[1],{score:1},null);
  const first=prompt('draft-a'),second=prompt('draft-b');
  assert.equal(first.slice(0,first.lastIndexOf('\n')),second.slice(0,second.lastIndexOf('\n')));
  assert.equal(JSON.parse(first.split('\n').at(-1)!).revision.code,'draft-a');
  assert.ok(!second.includes('draft-a'));
});
