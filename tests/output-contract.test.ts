import test from 'node:test';
import assert from 'node:assert/strict';
import {outputContract} from '../src/output-contract.ts';
import {validateStrategyPlan} from '../src/strategy.ts';

test('structured replies declare every field and reject changes to the agreed coder role',()=>{
  function check(schema:any){
    if(schema.type==='object'){
      assert.equal(schema.additionalProperties,false);
      assert.deepEqual(schema.required,Object.keys(schema.properties));
      Object.values(schema.properties).forEach(check);
    }
    if(schema.items)check(schema.items);
    schema.anyOf?.forEach(check);
  }
  for(const purpose of ['lead','research','coder','reviewer','promotion','strategy','review-question','review-diagnosis','review-decision'] as const)
    check(outputContract(purpose).schema);

  const {decode}=outputContract('coder');
  const reply={status:'supported',code:'implementation',inputs:{fields:['close'],minHistory:2,windowSeconds:null,maxAgeSeconds:null},
    inputsReason:null,reason:null};
  assert.deepEqual(JSON.parse(decode(JSON.stringify(reply))),{status:'supported',code:reply.code,inputs:{fields:['close'],minHistory:2}});
  assert.throws(()=>decode(JSON.stringify({...reply,hypothesis:'replacement'})));
  const exact={...reply.inputs,maxAgeSeconds:0};
  assert.equal(JSON.parse(decode(JSON.stringify({...reply,inputs:exact}))).inputs.maxAgeSeconds,0);
  for(const change of [{minHistory:0},{windowSeconds:0},{maxAgeSeconds:-1},{fields:['']}])
    assert.throws(()=>decode(JSON.stringify({...reply,inputs:{...reply.inputs,...change}})));
});

test('strategy configJson retains nested nulls and cannot introduce nonfinite numbers',()=>{
  const fields={title:'Example',source:'source',strategyClass:'Example',configClass:'ExampleConfig'};
  const plan=(configJson:string)=>validateStrategyPlan(JSON.parse(outputContract('strategy').decode(JSON.stringify({...fields,configJson}))));
  assert.deepEqual(plan('{"value":null}'),{...fields,config:{value:null}});
  for(const invalid of ['[]','null','broken','{"value":1e999}'])assert.throws(()=>plan(invalid));
});
