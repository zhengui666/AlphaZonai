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

test('promotion keeps support exceptions and avoids repeating a fully supported universe',()=>{
  const revision={code:'formula'} as Parameters<typeof promotionPrompt>[1];
  const instrumentSupport={A:{series:1,supportedSeries:1},B:{series:1,supportedSeries:1}};
  const initial={series:2,supportedSeries:2,instrumentSupport};
  const later={series:2,supportedSeries:1,instrumentSupport:{...instrumentSupport,B:{series:1,supportedSeries:0}}};
  const prompt=promotionPrompt('context',revision,{coverage:initial},{confirmation:[{coverage:later}]});
  const {prediction,increment}=JSON.parse(prompt.split('\n').at(-1)!);
  assert.deepEqual(prediction.coverage,{series:2,supportedSeries:2});
  assert.deepEqual(increment.confirmation[0].coverage,later);
  assert.ok(initial.instrumentSupport.B);
});
