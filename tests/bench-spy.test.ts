import assert from 'node:assert/strict';
import test from 'node:test';
import {benchmarkRoles} from './bench-spy.mjs';

test('requested benchmark model must exist on each configured connection without fallback', async()=>{
  const roles={lead:{connection:'chatgpt',model:'original'},coder:{connection:'api-key',model:'original'}};
  const connect=async connection=>({
    async *pages(method){
      assert.equal(method,'model/list');
      const names=connection==='chatgpt'?['astra6.3','sol6.2']:['astra6.3'];
      for(const model of names)yield {model,displayName:model,supportedReasoningEfforts:[{reasoningEffort:'medium'}],
        defaultReasoningEffort:'medium',serviceTiers:[],defaultServiceTier:null};
    },
  });
  const selected=await benchmarkRoles(roles,'astra6.3',connect);
  assert.equal(selected.lead.model,'astra6.3');
  assert.equal(selected.coder.effort,'medium');
  assert.equal(roles.lead.model,'original');
  await assert.rejects(benchmarkRoles(roles,'sol6.2',connect),/MODEL_UNKNOWN/);
});
