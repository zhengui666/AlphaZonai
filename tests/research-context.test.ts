import { test } from 'node:test';
import assert from 'node:assert/strict';
import {agentWriteError,researchDirection,researchPromptContext,runAdmission,sameRunAdmission} from '../src/research-context.ts';

test('research direction is optional, immutable for retries, and not a holding-period override',()=>{
  assert.equal(researchDirection(undefined),'');
  assert.throws(()=>researchDirection('a'.repeat(4001)),/INVALID_RESEARCH_DIRECTION/);
  const direction='假设：成交量放大后的反转有预测价值';
  const a=runAdmission({direction:'  '+direction+' ',horizon:5,unrecognized:'not stored'});
  const b=runAdmission({horizon:5,direction});
  assert.deepEqual(a,b);
  assert.equal(sameRunAdmission(a,b),true);
  assert.equal(sameRunAdmission(a,runAdmission({horizon:5,direction:'New goal'})),false);
  assert.equal(sameRunAdmission(undefined,b),true);
  const context=researchPromptContext({direction,horizon:5,barSpec:'1-MINUTE-LAST'});
  assert.match(context,/"predictionHorizonMinutes":5/);
  assert.match(context,/entry and exit rules set its holding period/);
  assert.match(researchPromptContext({}),/"researchDirection":null/);
});

test('agent write paths separate browser use, local CLI and configured bearer auth',()=>{
  const localHost=true;
  assert.equal(agentWriteError({localHost,origin:'http://localhost:25447'}),'WEB_READ_ONLY');
  assert.equal(agentWriteError({localHost,browser:'same-origin',authorization:'Bearer one'},'one'),'WEB_READ_ONLY');
  assert.equal(agentWriteError({localHost}),null);
  assert.equal(agentWriteError({localHost:false}),'AGENT_AUTH_REQUIRED');
  assert.equal(agentWriteError({localHost,authorization:'Bearer two'},'one'),'AGENT_AUTH_REQUIRED');
  assert.equal(agentWriteError({localHost:false,authorization:'Bearer one'},'one'),null);
});

test('a retry preserves the native catalog query and the return price field',()=>{
  const data={data_cls:'nautilus_trader.model.data:TradeTick',identifiers:['ONE.VENUE'],metadata:{size:1,venue:'X'}};
  const first=runAdmission({data,targetField:'price'});
  const retry=runAdmission({targetField:'price',data:{metadata:{venue:'X',size:1},identifiers:['ONE.VENUE'],data_cls:data.data_cls}});
  assert.ok(sameRunAdmission(first,retry));
  assert.equal(sameRunAdmission(first,runAdmission({data:{...data,identifiers:['TWO.VENUE']},targetField:'price'})),false);
  assert.equal(sameRunAdmission(first,runAdmission({data,targetField:'size'})),false);
  assert.equal(sameRunAdmission(first,runAdmission({data,targetField:'price',instrumentField:'series_id'})),false);
  assert.equal(sameRunAdmission(runAdmission({}),first),false);
  assert.throws(()=>runAdmission({data:[]}),/BAD_REQUEST/);
});

test('cross-sectional clock settings are positive integer seconds and part of a retry',()=>{
  const clock={evaluationMode:'cross_sectional',decisionIntervalSeconds:10,maxQuoteAgeSeconds:2};
  const admitted=runAdmission(clock);
  assert.deepEqual(admitted,{direction:'',...clock});
  assert.equal(sameRunAdmission(admitted,runAdmission({...clock,maxQuoteAgeSeconds:3})),false);
  assert.equal(sameRunAdmission(admitted,runAdmission({...clock,evaluationMode:'time_series'})),false);
  assert.throws(()=>runAdmission({evaluationMode:'guess'}),/BAD_REQUEST/);
  const exhaustive=runAdmission({...clock,benchmarkComparisons:'all'});
  assert.equal(exhaustive.benchmarkComparisons,'all');
  assert.equal(sameRunAdmission(admitted,exhaustive),false);
  assert.throws(()=>runAdmission({benchmarkComparisons:'unknown'}),/BAD_REQUEST/);
  assert.throws(()=>runAdmission({decisionIntervalSeconds:0}),/BAD_REQUEST/);
  assert.throws(()=>runAdmission({maxQuoteAgeSeconds:1.5}),/BAD_REQUEST/);
});

test('run admission keeps exact parent selections across retries and deduplicates repeated IDs',()=>{
  const ids=['local:first:0.0@1','public:example:v1'];
  const chose=runAdmission({parentRevisionIds:ids});
  assert.ok(sameRunAdmission(chose,runAdmission({parentRevisionIds:[...ids,ids[0]]})));
  assert.ok(!sameRunAdmission(chose,runAdmission({parentRevisionIds:ids.slice(1)})));
  assert.ok(sameRunAdmission(runAdmission({}),runAdmission({parentRevisionIds:[]})));
  for(const invalid of [null,ids.join(','),[{}],[' '],Array(33).fill(ids[0])])
    assert.throws(()=>runAdmission({parentRevisionIds:invalid}),/BAD_REQUEST/);
});

test('walk-forward fold requests are retired and historical request IDs remain idempotent',()=>{
  const discovery=runAdmission({});
  assert.deepEqual(runAdmission({walkForwardFolds:0}),discovery);
  assert.throws(()=>runAdmission({walkForwardFolds:3}),/WALK_FORWARD_REMOVED/);
  for(const walkForwardFolds of [-1,0.5,'3',1e10])assert.throws(()=>runAdmission({walkForwardFolds}),/BAD_REQUEST/);

  const retry=(folds:number)=>runAdmission({walkForwardFolds:folds},true);
  assert.ok(sameRunAdmission(discovery,retry(0)));
  assert.ok(sameRunAdmission(retry(0),discovery));
  assert.ok(sameRunAdmission(retry(3),discovery));
  assert.ok(sameRunAdmission(retry(2),retry(2)));
  assert.ok(!sameRunAdmission(retry(2),discovery));
  assert.ok(!sameRunAdmission(retry(3),retry(0)));
  assert.ok(!sameRunAdmission(discovery,retry(3)));
});

test('verified field units belong to a run selection, not to the native catalog query',()=>{
  const request=runAdmission({data:{data_cls:'Bar'},fieldUnits:{volume:' BASE quantity ',size:'contracts'}});
  assert.deepEqual(request,{direction:'',data:{data_cls:'Bar'},fieldUnits:{volume:'BASE quantity',size:'contracts'}});
  assert.throws(()=>runAdmission({fieldUnits:{volume:1}}),/BAD_REQUEST/);
  assert.equal(sameRunAdmission(request,runAdmission({data:{data_cls:'Bar'},fieldUnits:{volume:'quote notional'}})),false);
  const prompt=researchPromptContext({...request,featureColumns:['volume']});
  assert.match(prompt,/"fieldUnits":\{"volume":"BASE quantity"\}/);
  assert.doesNotMatch(prompt,/"size":"contracts"/);
  assert.doesNotMatch(researchPromptContext({featureColumns:['volume']}),/"fieldUnits"/);
});

test('cross-sectional context distinguishes decision time from quote availability',()=>{
  const c=researchPromptContext({evaluationMode:'cross_sectional',decisionIntervalSeconds:300,maxQuoteAgeSeconds:60});
  assert.match(c,/reserved ts field is the decision time in UTC nanoseconds/);
  assert.match(c,/quote_ts is quote receipt or availability time, not the decision or exchange event time/);
  const t=researchPromptContext({evaluationMode:'time_series',decisionIntervalSeconds:300,maxQuoteAgeSeconds:60});
  assert.doesNotMatch(t,/reserved ts field is the decision time/);
});

test('seed-only API admission canonicalizes no-op flags and prevents UUID scope changes',()=>{
  const ordinary=runAdmission({}); const isolated=runAdmission({seedOnly:true});
  assert.deepEqual(ordinary,runAdmission({seedOnly:false}));
  assert.deepEqual(isolated,runAdmission({seedOnly:true,generations:0,parentRevisionIds:[]}));
  assert.ok(sameRunAdmission(isolated,runAdmission({seedOnly:true,generations:0})));
  assert.ok(!sameRunAdmission(isolated,ordinary));
  assert.ok(!sameRunAdmission(ordinary,isolated));
  assert.ok(!sameRunAdmission(undefined,isolated));
  assert.ok(sameRunAdmission(undefined,ordinary));
  for(const conflicts of [{seedOnly:'true'},{generations:1},{generations:-1},{generations:'0'},
    {parentRevisionIds:['revision']},{factorSources:{}},{factorLibrary:{}}]){
    assert.throws(()=>runAdmission({seedOnly:true,...conflicts}),/BAD_REQUEST/);
  }
});
