import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {authorizedStrategyWrite,callTarget,strategyEvidence,strategyPortfolios,strategyWindow,validateStrategyPlan,validateTargets} from '../src/strategy.ts';
const plan={title:'Control',strategyClass:'MyStrategy',configClass:'MyConfig',
  source:'class MyStrategy(Strategy):\n  pass\nclass MyConfig(StrategyConfig):\n  pass',config:{unknownConfigChoice:42}};

test('portfolio records retain native metrics and pending builds under their originating run',()=>{
  const metrics={filledOrders:4,pnl:{USD:{'PnL (total)':0},BTC:{'PnL (total)':-0.05}},returns:{'Sharpe Ratio (252 days)':null}};
  const legacy={status:'validated',bundle:{strategy:{strategy_path:'legacy:Signal',config:{plan:{title:'Prior signals'}}},backtest:{metrics}}};
  const portfolios=strategyPortfolios({
    first:{created:'2026-10-01',direction:'Original direction',strategies:{shared:legacy}},
    unused:{created:'2026-11-20'},
    recent:{created:'2026-11-01',preset:'minute',input:{direction:'Liquidity'},strategies:{
      shared:{status:'backtesting',plan,end:'2026-11-15',target:'history'},
      failed:{status:'failed',error:'STRATEGY_NO_FILLS',end:'2026-11-12'},
    }},
  });
  assert.deepEqual(portfolios.map(p=>[p.runId,p.strategies.map(s=>s.id)]),[['recent',['shared','failed']],['first',['shared']]]);
  const [recent,first]=portfolios;
  assert.deepEqual([recent.runPreset,recent.runDirection,first.runDirection],['minute','Liquidity','Original direction']);
  const [pending,failed]=recent.strategies;
  const [previous]=first.strategies;
  assert.deepEqual([pending.title,pending.strategyClass,pending.metrics],['Control','MyStrategy',null]);
  assert.deepEqual([failed.error,failed.metrics],['STRATEGY_NO_FILLS',null]);
  assert.deepEqual([previous.title,previous.strategyClass,previous.metrics],['Prior signals','Signal',metrics]);
  assert.ok(!Object.hasOwn(pending,'plan'));
});

test('strategy holdout starts at or after the catalog query end, including sub-millisecond timestamps',()=>{
  const requested={start:'2026-10-08',end:'2026-10-09'};
  const midnight=BigInt(Date.parse(requested.start))*1_000_000n;
  const research=(nanos:bigint)=>({input:{end:'2026-10-08T08:00+08:00'},coverage:{endExclusiveNs:String(nanos)}});
  const expected={start:'2026-10-08T00:00:00.000Z',end:'2026-10-09T00:00:00.000Z',researchEnd:'2026-10-08T00:00:00.000Z'};
  assert.equal(strategyWindow(research(midnight+1n),requested),null);
  assert.deepEqual(strategyWindow(research(midnight-1n),requested),expected);
  assert.deepEqual(strategyWindow(research(midnight),requested),expected);
  assert.equal(strategyWindow({...research(midnight-1n),benchmarkWindows:{confirmation:{endExclusiveNs:String(midnight+1n)}}},requested),null);
  assert.equal(strategyWindow({...research(midnight+1n),benchmarkWindows:{confirmation:{endExclusiveNs:String(midnight-1n)}}},requested),null);
  assert.deepEqual(strategyWindow({input:{end:'2026-10-08'}},requested),expected);
});

test('accepts arbitrary native source and rejects ambiguous or extraneous payloads',()=>{
  assert.deepEqual(validateStrategyPlan(plan),plan);
  assert.throws(()=>validateStrategyPlan({...plan,command:'anything'}),/STRATEGY_PLAN_INVALID/);
  assert.throws(()=>validateStrategyPlan({...plan,configClass:'MyStrategy'}),/STRATEGY_PLAN_INVALID/);
  assert.throws(()=>validateStrategyPlan({...plan,strategyClass:'other:Foreign'}),/STRATEGY_PLAN_INVALID/);
  assert.throws(()=>validateStrategyPlan({...plan,source:''}),/STRATEGY_PLAN_INVALID/);
});

test('bearer authorizes writes; absence and mismatches do not',()=>{
  assert.equal(authorizedStrategyWrite('Bearer configured','configured'),true);
  assert.equal(authorizedStrategyWrite('Bearer misconfigured','configured'),false);
  assert.equal(authorizedStrategyWrite(undefined,'configured'),false);
});

test('receiver settings accept local and SSH targets and restrict each target to its saved roles',async()=>{
  const local={id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/etc/alpha/history.json'};
  const remote={id:'stage',label:'Staging',kind:'ssh',roles:['deploy'],alias:'alpha-stage',sshConfig:'/etc/alpha/ssh/config'};
  const targets=validateTargets([local,remote]);
  assert.deepEqual(targets,[local,remote]);
  assert.throws(()=>validateTargets([local,local]),/STRATEGY_TARGET_CONFIG/);
  assert.throws(()=>validateTargets([{...remote,sshConfig:'relative'}]),/STRATEGY_TARGET_CONFIG/);
  await assert.rejects(callTarget({python:'python3',targets},'history','stage',{},new AbortController().signal),/STRATEGY_TARGET_MISSING/);
});

test('an opted-in target refuses a legacy receipt without cash evidence',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-audit-'));
  try{
    const script=join(dir,'receiver.cjs'), executable=join(dir,'receiver');
    await writeFile(script,`const req=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      console.log(JSON.stringify({schema:2,kind:'backtest',id:req.id,nautilus:'1.231.0',
        strategy:{strategy_path:'strategy:S',config_path:'strategy:C'},source:'strategy',
        metrics:{filledOrders:1,...(req.require_cash_audit&&req.id==='supported'
          &&{cashAudit:{version:1,status:'reconciled'}})}}));`);
    await writeFile(executable,`#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,{mode:0o700});
    const raw={id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/test'};
    const request=(required:boolean,id:string)=>callTarget({python:executable,
      targets:validateTargets([{...raw,requireCashAudit:required}])},'history','backtest',{id},new AbortController().signal);
    assert.equal((await request(false,'unsupported')).metrics.filledOrders,1);
    await assert.rejects(request(true,'unsupported'),/STRATEGY_RECEIPT_INVALID/);
    assert.equal((await request(true,'supported')).metrics.cashAudit.status,'reconciled');
    assert.throws(()=>validateTargets([{...raw,requireCashAudit:'true'}]),/STRATEGY_TARGET_CONFIG/);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});

test('an opted-in target requires a valid native session receipt',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-session-audit-'));
  try{
    const executable=join(dir,'receiver'), script=join(dir,'receiver.cjs');
    await writeFile(script,`const req=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      const audit={version:1,status:'reconciled',calendar:'fixture-v1',sessions:1,fills:1,
        coverageSha256:req.id==='bad-coverage'?'invalid':'b'.repeat(64),
        policySha256:req.id==='bad-digest'?'invalid':'a'.repeat(64)};
      console.log(JSON.stringify({schema:2,kind:'backtest',id:req.id,nautilus:'1.231.0',
        strategy:{strategy_path:'strategy:S',config_path:'strategy:C'},source:'strategy',
        metrics:{filledOrders:1,...(req.require_session_audit&&req.id!=='legacy'&&{sessionAudit:audit})}}));`);
    await writeFile(executable,`#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,{mode:0o700});
    const raw={id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/test'};
    const request=(required:boolean,id:string)=>callTarget({python:executable,
      targets:validateTargets([{...raw,requireSessionAudit:required}])},'history','backtest',{id},new AbortController().signal);
    assert.equal((await request(false,'legacy')).metrics.filledOrders,1);
    await assert.rejects(request(true,'legacy'),/STRATEGY_RECEIPT_INVALID/);
    await assert.rejects(request(true,'bad-digest'),/STRATEGY_RECEIPT_INVALID/);
    await assert.rejects(request(true,'bad-coverage'),/STRATEGY_RECEIPT_INVALID/);
    assert.equal((await request(true,'supported')).metrics.sessionAudit.status,'reconciled');
    assert.throws(()=>validateTargets([{...raw,requireSessionAudit:'true'}]),/STRATEGY_TARGET_CONFIG/);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});

test('strategy generation receives shortlisted factors and their discovery scores',()=>{
  const r={generations:[{elites:['1.2'],rows:[{id:'1.2',scores:{ic:0.2},rawScores:{ic:-0.2},direction:-1,coverage:{scoredRows:20},revisions:[{name:'One',formula:'some formula',code:'factor source',evaluationMode:'time_series',inputs:{minHistory:5}}]},{id:'1.3',revisions:[]}]}]};
  const e=strategyEvidence(r);
  assert.equal(e.length,1);
  assert.equal(e[0].id,'1.2');
  assert.equal(e[0].source,'factor source');
  assert.deepEqual(e[0].scores,{ic:0.2});
  assert.deepEqual(e[0].rawScores,{ic:-0.2});
  assert.equal(e[0].direction,-1);
  assert.ok(!Object.hasOwn(e[0],'walkForward'));
  assert.equal(e[0].evaluationMode,'time_series');
  assert.deepEqual(e[0].inputs,{minHistory:5});
  assert.equal(e[0].coverage.scoredRows,20);
});

test('a walk-forward selection from earlier discovery stays in the bounded strategy handoff',()=>{
  const rows=Array.from({length:10},(_,i)=>({id:String(i),revisions:[{code:'c'+i,revisionId:i+'@1'}]}));
  const testWindow={testStartNs:'100',testEndNs:'200',test:{scores:{ic:-0.1}}};
  const result=strategyEvidence({generations:[{elites:rows.map(row=>row.id),rows}],
    walkForward:{folds:[{selected:'0',...testWindow}]}});
  assert.equal(result.length,8);
  const winner=result.find(row=>row.id==='0');
  assert.equal(winner?.revisionId,'0@1');
  assert.deepEqual(winner?.walkForward,[testWindow]);
  assert.deepEqual(result.find(row=>row.id==='9')?.walkForward,[]);
});

test('completed no-fills receipts require explicit caller opt-in and populated replay evidence',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-zero-fills-'));
  try{
    const executable=join(dir,'receiver'), script=join(dir,'receiver.cjs');
    await writeFile(script,`const req=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      if(req.id==='unforwarded'&&Object.hasOwn(req,'allow_zero_fills')) throw Error('caller opted in implicitly');
      if(req.id==='old-worker'){console.error('No executed orders in backtest');process.exit(1);}
      console.log(JSON.stringify({schema:2,kind:'backtest',id:req.id,nautilus:'1.231.0',
        strategy:{strategy_path:'strategy:S',config_path:'strategy:C'},source:'strategy',
        metrics:{filledOrders:req.id==='filled'||req.id==='unforwarded'?1:0,
          iterations:req.id==='empty'?0:10,
          ...(req.allow_zero_fills&&req.id!=='filled'&&req.id!=='missing'&&{disposition:'completed_no_fills'})}}));`);
    await writeFile(executable,`#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,{mode:0o700});
    const target={id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/test'};
    const call=(id:string,yes?:boolean)=>callTarget({python:executable,targets:validateTargets([target])},
      'history','backtest',{id,allow_zero_fills:true},new AbortController().signal,{allowZeroFills:yes});
    assert.equal((await call('unforwarded')).metrics.filledOrders,1);
    assert.equal((await call('filled',true)).metrics.filledOrders,1);
    assert.equal((await call('zero',true)).metrics.disposition,'completed_no_fills');
    await assert.rejects(call('zero'),/STRATEGY_RECEIPT_INVALID/);
    await assert.rejects(call('empty',true),/STRATEGY_RECEIPT_INVALID/);
    await assert.rejects(call('missing',true),/STRATEGY_RECEIPT_INVALID/);
    await assert.rejects(call('old-worker',true),/STRATEGY_NO_FILLS/);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});

test('terminal evidence is explicit, consistent, and unavailable through request metadata',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-terminal-'));
  try{
    const executable=join(dir,'receiver'), script=join(dir,'receiver.cjs');
    await writeFile(script,`const req=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      if(req.id==='unforwarded'&&Object.hasOwn(req,'include_terminal_receipt')) throw Error('untrusted opt-in');
      const audit=req.include_terminal_receipt&&req.id!=='absent' || req.id==='unexpected';
      console.log(JSON.stringify({schema:2,kind:'backtest',id:req.id,nautilus:'1.231.0',
        strategy:{strategy_path:'strategy:S',config_path:'strategy:C'},source:'strategy',
        metrics:{filledOrders:1,orders:1,...(audit&&{terminalReceipt:{version:1,flat:req.id!=='bad-flat',
          openPositions:[],allOrdersTerminal:true,orders:[{terminal:true,fills:[{}]}]}}),
          ...(req.id==='performance'&&{pnl:{}})}}));`);
    await writeFile(executable,`#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,{mode:0o700});
    const target={id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/test'};
    const call=(id:string,includeTerminalReceipt=false)=>callTarget({python:executable,targets:validateTargets([target])},
      'history','backtest',{id,include_terminal_receipt:true},new AbortController().signal,{includeTerminalReceipt});
    assert.equal((await call('unforwarded')).metrics.terminalReceipt,undefined);
    assert.equal((await call('opted-in',true)).metrics.terminalReceipt.flat,true);
    await assert.rejects(call('unexpected'),/STRATEGY_RECEIPT_INVALID/);
    for(const id of ['absent','bad-flat','performance'])
      await assert.rejects(call(id,true),/STRATEGY_RECEIPT_INVALID/);
  }finally{
    await rm(dir,{recursive:true,force:true});
  }
});

test('legacy strategy caller cannot opt in to settlement diagnostics via request metadata',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'alpha-cash-diagnostic-'));
  try{
    const executable=join(dir,'receiver'),script=join(dir,'receiver.cjs');
    await writeFile(script,`const req=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      if(Object.hasOwn(req,'include_settlement_audit'))throw Error('untrusted opt-in');
      console.log(JSON.stringify({schema:2,kind:'backtest',id:req.id,nautilus:'1.231.0',
        strategy:{strategy_path:'strategy:S',config_path:'strategy:C'},source:'strategy',
        metrics:{filledOrders:1,...(req.id==='unexpected'&&{settlementAudit:{status:'covered'}})}}));`);
    await writeFile(executable,`#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,{mode:0o700});
    const target={id:'history',label:'History',kind:'local',roles:['backtest'],profile:'/test'};
    const call=(id:string)=>callTarget({python:executable,targets:validateTargets([target])},'history','backtest',
      {id,include_settlement_audit:true},new AbortController().signal);
    assert.equal((await call('ordinary')).metrics.filledOrders,1);
    await assert.rejects(call('unexpected'),/STRATEGY_RECEIPT_INVALID/);
  }finally{await rm(dir,{recursive:true,force:true});}
});
