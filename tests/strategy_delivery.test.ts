import test from 'node:test';
import assert from 'node:assert/strict';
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
  assert.equal(receiverProblem(JSON.stringify({stage:'stage',code})),'STRATEGY_BACKTEST_FAILED');
  assert.equal(receiverProblem('{"stage":"backtest","code":"secret"}'),'STRATEGY_BACKTEST_FAILED');
});

test('targets sharing a profile keep their own labels and report missing calendars',async()=>{
  const profile=new URL('../package.json',import.meta.url).pathname;
  const targets=validateTargets(['one','two'].map(id=>({id,label:id,kind:'local',roles:['backtest'],profile})));
  const views=await targetViews({python:'python3',targets});
  assert.deepEqual(views.map(v=>v.label),['one','two']);
  assert.equal(views[0].summary.error,'STRATEGY_PLAN_INVALID');
  assert.deepEqual(views[0].summary,views[1].summary);
  assert.equal((await targetViews({python:'/missing/python',targets}))[0].summary.error,'STRATEGY_TARGET_CONFIG');
});
