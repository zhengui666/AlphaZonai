import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {Harness,createRegistry} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createModels} from '@earendil-works/pi-ai/models';
import {createCogAlpha} from '../src/extension.ts';
import {importPerformance,performanceReport} from '../src/performance.ts';
import {ReviewInputs,Reviews,reviewRequest,sameReviewRequest} from '../src/review.ts';

test('retrying a review preserves its primary report, question and language',()=>{
  const ids=[randomUUID(),randomUUID()];
  const raw={id:randomUUID(),reportIds:ids};
  const request=reviewRequest(raw);
  assert.ok(sameReviewRequest(request,reviewRequest({...raw,objective:'  ',language:'zh-CN'})));
  assert.ok(!sameReviewRequest(request,reviewRequest({...raw,reportIds:[...ids].reverse()})));
  assert.ok(!sameReviewRequest(request,reviewRequest({...raw,objective:'Compare fills'})));
  assert.ok(!sameReviewRequest(request,reviewRequest({...raw,language:'en'})));
  const saved=reviewRequest(raw,{language:'en',objective:'Trading costs'});
  assert.deepEqual(saved,{...raw,kind:'question',language:'en',objective:'Trading costs'});
  assert.ok(sameReviewRequest(request,reviewRequest({...raw,language:'zh-CN',objective:''},saved)));
  assert.throws(()=>reviewRequest({...raw,reportIds:[ids[0],ids[0]]}),/BAD_REQUEST/);
});

test('review resumes its decision from the persisted diagnosis after restart',{timeout:10000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-review-'));
  const id=randomUUID(),report=performanceReport({
    id:randomUUID(),sessionId:randomUUID(),mode:'live',accountId:'CASH-1',strategyId:'TREND-001',
    asOf:'2026-11-27T01:00:00Z',currencies:[],balances:[],fills:[],positions:[],
  });
  const period={date:'2026-11-26',start:'2026-11-25T16:00:00Z',end:'2026-11-26T16:00:00Z'};
  const refs=[report.id],uncertainty='No closed positions in the supplied history.';
  const diagnosis={findings:[{observation:'The report contains zero positions.',refs,uncertainty}]};
  const decision={action:'insufficient',reason:'A closed sample is missing.',refs,uncertainty,nextStep:'Inspect the next closed position.'};
  const decisions={strategy:decision,portfolio:decision,parameters:decision};
  const firstDecision=Promise.withResolvers<void>();
  const calls:string[]=[];
  let rejectDecision=false;
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const {PerformanceReview,extension}=createCogAlpha(workers,undefined,async(api,_ctx,key,prompt)=>{
    calls.push(key);
    if(key==='review:diagnosis')return JSON.stringify(diagnosis);
    assert.ok(prompt.includes(diagnosis.findings[0].observation));
    if(calls.length===2){
      firstDecision.resolve();
      await delay(60000,undefined,{signal:api.signal});
    }
    return rejectDecision?'{"strategy":42}':JSON.stringify(decisions);
  });
  const open=async()=>{
    const registry=createRegistry();registry.install(extension);
    return Harness.open(await openNodeSqliteStorage(join(dir,'review.sqlite')),{models:createModels(),registry},ctx);
  };
  let h=await open();
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      await importPerformance(tx,report);
      (await tx.doc(Reviews)).reviews[id]={id,status:'diagnosing'};
      return tx.createTask(PerformanceReview,{id,reportIds:refs,kind:'full',objective:'Review trading costs.',language:'en',period},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await firstDecision.promise;
    const partial=(await h.snapshot(Reviews,ctx))!.reviews[id];
    assert.equal(partial.status,'deciding');
    assert.deepEqual(partial.diagnosis,diagnosis);
    const inputs=(await h.snapshot(ReviewInputs,id,ctx))!;
    assert.equal(inputs.language,'en');
    assert.deepEqual(inputs.period,period);
    assert.equal(inputs.reports[0].ref,report.id);
    await h.close(ctx);
    h=await open();h.resume();
    await h.waitForTask(task,ctx);
    const final=(await h.snapshot(Reviews,ctx))!.reviews[id];
    assert.equal(final.status,'completed');
    assert.deepEqual(final.decisions,decisions);
    assert.deepEqual(await h.snapshot(ReviewInputs,id,ctx),inputs);
    assert.deepEqual(calls,['review:diagnosis','review:decision','review:decision']);

    rejectDecision=true;
    const retry=randomUUID();
    const failedTask=await (await h.root(ctx)).commit(async tx=>{
      (await tx.doc(Reviews)).reviews[retry]={id:retry,status:'diagnosing'};
      return tx.createTask(PerformanceReview,{id:retry,reportIds:refs,kind:'full',objective:'',language:'en'},{ownership:{kind:'conversation'}});
    },ctx);
    assert.equal((await h.waitForTask(failedTask,ctx)).state.outcome.status,'failed');
    const failed=(await h.snapshot(Reviews,ctx))!.reviews[retry];
    assert.equal(failed.error,'MODEL_FORMAT');
    assert.deepEqual(failed.diagnosis,diagnosis);
    assert.equal(failed.decisions,undefined);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('fees have no provider dependency, a free question needs one grounded response',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-fees-'));
  const id=randomUUID(),report=performanceReport({id,sessionId:randomUUID(),mode:'live',accountId:'A',strategyId:'B',
    coverageStart:'2026-11-25T16:00:00Z',asOf:'2026-11-26T16:00:00Z',balances:[],currencies:[],positions:[],
    fills:['2026-11-25T16:00:00Z','2026-11-26T15:59:59.999999999Z','2026-11-26T16:00:00Z'].map((time,index)=>({
      time,tradeId:String(index),orderId:'order',positionId:null,instrument:'instrument',side:'BUY',quantity:'1',price:'1',
      currency:'USD',commission:'0.1 USD',liquidity:'TAKER',
    })),
  });
  const calls:string[]=[];
  const {PerformanceReview,extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},
    undefined,async(_api,_ctx,key)=>{calls.push(key);return JSON.stringify({answer:'0.3 USD',refs:[id+'/fee-total']});});
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'review.sqlite')),{models:createModels(),registry},ctx);
  t.after(async()=>{await h.close(ctx);await rm(dir,{recursive:true,force:true});});
  const root=await h.root(ctx);
  await root.commit(tx=>importPerformance(tx,report),ctx);
  const submit=async(options:object)=>{
    const input=reviewRequest({id:randomUUID(),reportIds:[id],...options});
    const task=await root.commit(async tx=>{
      const task=await tx.createTask(PerformanceReview,input,{ownership:{kind:'conversation'}});
      (await tx.doc(Reviews)).reviews[input.id]={...input,status:'preparing',created:new Date().toISOString(),mode:'live',task};
      return task;
    },ctx);
    h.resume();
    assert.equal((await h.waitForTask(task,ctx)).state.outcome.status,'completed');
    return input.id;
  };
  const fees=await submit({kind:'fees',date:'2026-11-26'});
  assert.equal((await h.snapshot(ReviewInputs,fees,ctx))!.feeTotals[0].currencies[0].total,'0.2');
  assert.deepEqual(calls,[]);
  const question=await submit({objective:'What did I pay?'});
  assert.deepEqual(calls,['review:question']);
  assert.equal((await h.snapshot(Reviews,ctx))!.reviews[question].answer!.answer,'0.3 USD');
  assert.throws(()=>reviewRequest({id:randomUUID(),reportIds:[id],kind:'fees',date:'2026-02-30'}),/BAD_REQUEST/);
});
