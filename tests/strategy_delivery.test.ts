import test from 'node:test';
import assert from 'node:assert/strict';
import {submitStudy} from '../src/studies.ts';
import {ctx} from '../src/store.ts';
import {receiverProblem,authorizedStrategyWrite,callTarget,targetViews,validateTargets} from '../src/strategy.ts';

test('bearer authorizes writes; absence and mismatches do not',()=>{
  assert.equal(authorizedStrategyWrite('Bearer configured','configured'),true);
  assert.equal(authorizedStrategyWrite('Bearer misconfigured','configured'),false);
  assert.equal(authorizedStrategyWrite(undefined,'configured'),false);
});

test('only local backtest profiles may receive studies',async()=>{
  const local={id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/etc/alpha/history.json'};
  const targets=validateTargets([local]);
  assert.deepEqual(targets,[local]);
  for(const invalid of [[local,local],[{...local,kind:'ssh'}],[{...local,roles:['deploy']}],[{...local,profile:'relative'}]])
    assert.throws(()=>validateTargets(invalid),/STRATEGY_TARGET_CONFIG/);
  const request={id:'a',study:{},start:'2018-01-01',end:'2019-01-01',research_end:'2018-01-01'};
  await assert.rejects(callTarget({python:'python3',targets},'unknown',request,new AbortController().signal),/STRATEGY_TARGET_MISSING/);
  const previous=process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS;
  try{
    for(const seconds of ['0','1.5','2147479']){
      process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS=seconds;
      await assert.rejects(callTarget({python:'python3',targets},'history',request,new AbortController().signal),/STRATEGY_TARGET_CONFIG/);
    }
  }finally{
    if(previous===undefined)delete process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS;
    else process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS=previous;
  }
});

test('receiver issues are limited to structured codes for the expected operation',()=>{
  assert.equal(receiverProblem('No executed orders in backtest'),'STRATEGY_BACKTEST_FAILED');
  const code='STRATEGY_RECEIVER_TIMEOUT';
  assert.equal(receiverProblem(JSON.stringify({stage:'backtest',code})),code);
  assert.equal(receiverProblem('{"stage":"backtest","code":"STRATEGY_RECEIPT_TOO_LARGE"}'),'STRATEGY_RECEIPT_TOO_LARGE');
  assert.equal(receiverProblem(JSON.stringify({stage:'stage',code})),'STRATEGY_BACKTEST_FAILED');
  assert.equal(receiverProblem('{"stage":"backtest","code":"secret"}'),'STRATEGY_BACKTEST_FAILED');
});

test('targets sharing a profile keep their own labels and report missing calendars',async()=>{
  const profile=new URL('../package.json',import.meta.url).pathname;
  const targets=validateTargets(['one','two','three'].map(id=>({id,label:id,kind:'local',roles:['backtest'],
    profile:id==='three'?new URL('../package-lock.json',import.meta.url).pathname:profile})));
  const [views,reversed]=await Promise.all([targets,targets.toReversed()].map(list=>targetViews({python:'python3',targets:list})));
  assert.deepEqual(reversed,views.toReversed());
  assert.deepEqual(views.map(v=>v.label),['one','two','three']);
  assert.equal(views[0].summary.error,'STRATEGY_PLAN_INVALID');
  assert.deepEqual(views[0].summary,views[1].summary);
  assert.equal(views[2].summary.error,'STRATEGY_PLAN_INVALID');
  assert.notEqual(views[0].summary.revision,views[2].summary.revision);
  assert.equal((await targetViews({python:'/missing/python',targets}))[0].summary.error,'STRATEGY_TARGET_CONFIG');
});

test('ordered observation windows reject execution and missing UTC dates before model or enqueue',async()=>{
  const args={target:'history',id:'10000000-1000-4000-8000-100000000000',start:'2020-01-01',end:'2020-01-04'};
  const replay={action:'replay',factors:['20000000-2000-4000-8000-200000000000']};
  const research={action:'research',brief:'Study native events',query:'event order',config:{},generations:1};
  const settings={python:'unused',targets:validateTargets([
    {id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/profile.json'},
  ])};
  const enqueue=new Error('enqueue boundary');
  const admit=(raw:unknown,dates:string[],observationOnly?:true)=>{
    type Admission=Parameters<typeof submitStudy>[0];
    let reads=0;
    const root={commit:async fn=>{
      if(++reads===2)throw enqueue;
      return fn({db:{prepare:()=>({get:()=>undefined})}});
    }} as Admission['root'];
    return submitStudy({root,ctx,raw,settings,Study:null as unknown as Admission['Study'],
      models:()=>assert.fail('No model may be selected for a rejected observation request'),
      describe:async()=>({dates,observationOnly,inputs:['OrderBookDelta','TradeTick'],nameCount:2,fee:'',
        latencyNs:0,revision:'test'})});
  };
  const allDates=['2020-01-01','2020-01-02','2020-01-03'];
  const gap=['2020-01-01','2020-01-03'];
  for(const action of [replay,research]){
    assert.deepEqual(await admit({...args,...action,execute:true},allDates,true),{
      status:400,body:{code:'STRATEGY_PLAN_INVALID'},
    });
    assert.deepEqual(await admit({...args,...action,execute:false},gap,true),{
      status:400,body:{code:'STRATEGY_BACKTEST_DATES'},
    });
  }
  await assert.rejects(admit({...args,...replay,execute:false},allDates,true),error=>error===enqueue);
  await assert.rejects(admit({...args,...replay,execute:true},gap),error=>error===enqueue);
});
