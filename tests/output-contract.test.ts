import test from 'node:test';
import assert from 'node:assert/strict';
import {outputContract} from '../src/output-contract.ts';


test('structured replies declare every field and reject changes to the agreed factor contract',()=>{
  function check(schema:any){
    if(schema.type==='object'){
      assert.equal(schema.additionalProperties,false);
      assert.deepEqual(schema.required,Object.keys(schema.properties));
      Object.values(schema.properties).forEach(check);
    }
    if(schema.items)check(schema.items);
    schema.anyOf?.forEach(check);
  }
  for(const purpose of ['factor','review-question','review-diagnosis','review-decision'] as const)
    check(outputContract(purpose).schema);

  const {decode}=outputContract('factor');
  const reply={title:'Example',source:'source'};
  assert.deepEqual(JSON.parse(decode(JSON.stringify(reply))),reply);
  assert.throws(()=>decode(JSON.stringify({...reply,hypothesis:'replacement'})));
});
