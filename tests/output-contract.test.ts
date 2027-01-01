import test from 'node:test';
import assert from 'node:assert/strict';
import {outputContract} from '../src/output-contract.ts';

test('diagnosis quotes numeric fields from this request with the original units',()=>{
  const {decode}=outputContract('study-diagnosis',JSON.stringify({
    feedback:[{factor:{count:0,probe:{mean:'-0.001315308666554282000612100087'}},coverage:{firstScheduled:'2026-12-09'},icSamples:{askToBid:{firstAtNs:'1481461200000000001'}}},{factor:{count:37},id:'12345',costs:{pnl:{net:'9007199254740993.00'}}}],
    comparison:{delta:-0.0123,netDelta:'-6.00',fillOverlap:{equityBuys:{baseline:{sharedUsd:'133.00'}}}},
  }));
  const quote=(diagnosis:string)=>JSON.parse(decode(JSON.stringify({diagnosis,action:'stop',topic:'missing data'}))).diagnosis;
  assert.equal(quote('{{/feedback/0/factor/count}} vs {{/feedback/1/factor/count}}'), '0 vs 37');
  assert.equal(quote('{{/feedback/0/icSamples/askToBid/firstAtNs}}'),'1481461200000000001');
  assert.equal(quote('On {{/feedback/0/coverage/firstScheduled}}'),'On 2026-12-09');
  assert.equal(quote('Delta {{/comparison/delta}}.'),'Delta -0.0123.');
  assert.equal(quote('{{/feedback/0/factor/probe/mean}}'),'-0.001315308666554282000612100087');
  assert.equal(quote('{{/comparison/fillOverlap/equityBuys/baseline/sharedUsd}}'),'133.00');
  assert.equal(quote('{{/feedback/1/costs/pnl/net}} ({{/comparison/netDelta}})'), '9007199254740993.00 (-6.00)');
  assert.equal(quote('{{/feedback/1/id}} or {{/feedback/2/factor/count}}'),'unavailable or unavailable');
  assert.equal(quote('No comparison.'),'No comparison.');
});

test('a requested refinement quotes native quantities and clocks without deciding the action',()=>{
  const costs={bySelection:{fullyPriced:{shares:'47'}},examples:[{price:'5.0400',orderId:'76543',
    submissionQuote:{receiptNs:'1731617300123456789'}}]};
  const rank={examples:[{marks:[{instrument:'0123',entryAsk:'5.05',score:'-17/31',exitBid:'5/1'}]}]};
  const {schema,decode}=outputContract('study-diagnosis',JSON.stringify({parents:[{}],feedback:[{rank,costs}]}));
  assert.deepEqual(schema.required,['diagnosis','topic']);
  const fields=['costs/bySelection/fullyPriced/shares','costs/examples/0/price','costs/examples/0/submissionQuote/receiptNs',
    'rank/examples/0/marks/0/entryAsk','rank/examples/0/marks/0/score','rank/examples/0/marks/0/exitBid',
    'rank/examples/0/marks/0/instrument','costs/examples/0/orderId'];
  const reply={topic:'liquidity',diagnosis:fields.map(f=>'{{/feedback/0/'+f+'}}').join(' ')};
  const value={topic:reply.topic,diagnosis:'47 5.0400 1731617300123456789 5.05 -17/31 unavailable unavailable unavailable'};
  assert.deepEqual(JSON.parse(decode(JSON.stringify(reply))),value);
  assert.deepEqual(JSON.parse(decode(JSON.stringify({...reply,action:'keep'}))),value);
});

test('diagnosis preserves execution units and actor scores without copying identifiers',()=>{
  const factor={examples:[{atNs:'1726000200012345678',scores:{'BRK.B.XNYS':'7/13'},selected:['0440']}],样本数:19};
  const execution={feeSchedule:{rate:'0.00350',kind:'1234'},closeSlotsNs:[['0','31000000000']]};
  const {decode}=outputContract('study-diagnosis',JSON.stringify({feedback:[{factor,execution}]}));
  const paths=['factor/样本数','factor/examples/0/atNs','factor/examples/0/scores/BRK.B.XNYS',
    'execution/feeSchedule/rate','execution/closeSlotsNs/0/1','factor/examples/0/selected/0','execution/feeSchedule/kind'];
  const diagnosis=paths.map(path=>'{{/feedback/0/'+path+'}}').join(' ');
  const reply=decode(JSON.stringify({action:'stop',topic:'liquidity',diagnosis}));
  assert.equal(JSON.parse(reply).diagnosis,'19 1726000200012345678 7/13 0.00350 31000000000 unavailable unavailable');
});

test('diagnosis uses the actual short-side marks, contract fees and collateral',()=>{
  const rank={examples:[{marks:[{entryBid:'1.40',exitAsk:'1.37'}]}]};
  const execution={entryCashFraction:'0.3',peakCollateralUsd:'5000.00',
    feeSchedule:{catPerEquivalentShare:'0.00001',orfPerContract:'0.02',occPerContract:'0.03'}};
  const {decode}=outputContract('study-diagnosis',JSON.stringify({feedback:[{rank,execution}]}));
  const paths=['rank/examples/0/marks/0/entryBid','rank/examples/0/marks/0/exitAsk',
    'execution/entryCashFraction','execution/peakCollateralUsd',...Object.keys(execution.feeSchedule).map(k=>'execution/feeSchedule/'+k)];
  const diagnosis=paths.map(path=>'{{/feedback/0/'+path+'}}').join(' ');
  assert.equal(JSON.parse(decode(JSON.stringify({action:'stop',topic:'liquidity',diagnosis}))).diagnosis,
    '1.40 1.37 0.3 5000.00 0.00001 0.02 0.03');
});

test('a missing plan cannot become the fixed context for later generations',()=>{
  const {decode}=outputContract('study-plan');
  assert.throws(()=>decode(JSON.stringify({plan:'  '})));
});

test('native cash strings survive diagnosis and only open calls can ask for more input',()=>{
  const sessions={netPnl:'32.1300',stability:{blocks:[{netPnl:'-0.007'}],worstBlockNet:'-0.007',netExBestDay:'0.00'}};
  const request=JSON.stringify({canInspect:true,feedback:[{role:'candidate',sessions}]});
  const first=outputContract('study-diagnosis',request);
  const diagnosis=['netPnl','stability/blocks/0/netPnl','stability/worstBlockNet','stability/netExBestDay']
    .map(p=>'{{/feedback/0/sessions/'+p+'}}').join(' ');
  const answer={action:'stop',diagnosis,topic:'liquidity',inspect:'candidate'};
  assert.equal(JSON.parse(first.decode(JSON.stringify(answer))).diagnosis,'32.1300 -0.007 -0.007 0.00');
  assert.throws(()=>first.decode(JSON.stringify({...answer,inspect:'baseline'})));
  assert.throws(()=>first.decode(JSON.stringify({...answer,action:'keep'})));
  assert.deepEqual(outputContract('study-plan','{"canConclude":true}').schema.required,['plan','next']);
  assert.deepEqual(outputContract('study-plan','{}').schema.required,['plan']);
});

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
  for(const purpose of ['factor','translation','study-plan','study-literature','study-diagnosis','review-question','review-diagnosis','review-decision'] as const)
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
  const legacy=JSON.stringify({...analyzed,action:undefined});
  assert.equal(JSON.parse(diagnosis.decode(legacy)).action,'improve');
  assert.throws(()=>outputContract('study-diagnosis','{}').decode(legacy));
  const compare=(...roles:string[])=>outputContract('study-diagnosis',JSON.stringify({feedback:roles.map(role=>({role}))}));
  const keep=JSON.stringify({...analyzed,action:'keep'});
  const first=compare('candidate');
  assert.deepEqual(first.schema.properties.action.enum,['improve','stop']);
  assert.throws(()=>first.decode(keep));
  assert.deepEqual(JSON.parse(compare('candidate','baseline').decode(keep)),JSON.parse(keep));
  assert.throws(()=>diagnosis.decode(JSON.stringify({...analyzed,action:'unknown'})));
  assert.equal(JSON.parse(diagnosis.decode(JSON.stringify({...analyzed,topic:'factor attribution'}))).topic,'factor attribution');
  assert.throws(()=>diagnosis.decode(JSON.stringify({diagnosis:'test',topic:'private brief'})));
});

test('source IDs come from the saved reading order, including cached papers and omitted references',()=>{
  const note={section:'Methods',formula:'x',costs:'none',market:'stocks',mechanism:'test'};
  const literature=[{id:'known',notes:note},{id:'new'},{id:'other'}];
  const prompt=JSON.stringify({literature});
  const reading=outputContract('study-literature',prompt);
  const factor=outputContract('factor',prompt);
  for(const {schema} of [reading,factor])assert.doesNotMatch(JSON.stringify(schema),/paperId/);

  const notes=[note,{...note,formula:'y'}];
  const wire={synthesis:'Overall',relevance:['Earlier','New','Contrast'],notes};
  const restored=JSON.parse(reading.decode(JSON.stringify(wire)));
  assert.deepEqual(restored.notes,[{paperId:'new',...notes[0]},{paperId:'other',...notes[1]}]);
  assert.equal(restored.synthesis,'Overall\n[known] Earlier\n[new] New\n[other] Contrast');
  assert.throws(()=>reading.decode(JSON.stringify({...wire,notes:[note]})));
  assert.throws(()=>reading.decode(JSON.stringify({...wire,relevance:['Only one']})));
  assert.throws(()=>reading.decode(JSON.stringify(restored)));
  assert.throws(()=>reading.decode(JSON.stringify({...wire,notes:restored.notes})));
  assert.deepEqual(JSON.parse(outputContract('study-literature').decode(JSON.stringify(restored))),restored);

  const ref={section:'Methods',application:'test'};
  const candidate={title:'Title',source:'code',hypothesis:'Idea',references:[ref,null,ref]};
  const saved=JSON.parse(factor.decode(JSON.stringify(candidate)));
  assert.deepEqual(saved.references,[{paperId:'known',...ref},{paperId:'other',...ref}]);
  assert.throws(()=>factor.decode(JSON.stringify({...candidate,references:[ref]})));
  assert.throws(()=>factor.decode(JSON.stringify(saved)));
  assert.throws(()=>factor.decode(JSON.stringify({...candidate,references:[saved.references[0],null,ref]})));
  assert.deepEqual(JSON.parse(outputContract('factor').decode(JSON.stringify(saved))),saved);

  const repair=outputContract('factor',JSON.stringify({literature,repair:saved}));
  assert.deepEqual(repair.schema.required,['source']);
  assert.throws(()=>repair.decode(JSON.stringify(saved)));
  assert.deepEqual(JSON.parse(repair.decode('{"source":"fixed"}')),{...saved,source:'fixed'});
});
