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
  for(const purpose of ['factor','study-plan','study-literature','study-diagnosis','review-question','review-diagnosis','review-decision'] as const)
    check(outputContract(purpose).schema);

  const {decode}=outputContract('factor');
  const reply={title:'Example',source:'source',hypothesis:'test',
    references:[{paperId:'a',section:'Methods',application:'test'}]};
  const reading={synthesis:'test',
    notes:[{paperId:'a',section:'Methods',formula:'x',costs:'none',market:'stocks',mechanism:'test'}]};
  assert.deepEqual(JSON.parse(outputContract('study-literature').decode(JSON.stringify(reading))),reading);
  assert.throws(()=>decode(JSON.stringify({...reply,notes:reading.notes})));
  assert.deepEqual(JSON.parse(decode(JSON.stringify(reply))),reply);
  assert.throws(()=>decode(JSON.stringify({...reply,hypothesis:undefined})));
  const diagnosis=outputContract('study-diagnosis');
  const analyzed={diagnosis:'Same account path',action:'stop',topic:'transaction costs'};
  assert.deepEqual(JSON.parse(diagnosis.decode(JSON.stringify(analyzed))),analyzed);
  assert.throws(()=>diagnosis.decode(JSON.stringify({...analyzed,action:'unknown'})));
  assert.throws(()=>diagnosis.decode(JSON.stringify({diagnosis:'test',topic:'private brief'})));
});
