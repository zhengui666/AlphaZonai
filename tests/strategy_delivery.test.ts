import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {ctx} from '../src/store.ts';
import {createStrategyTasks,submitStrategy,targetDigest,hasPendingStrategies,reconcileStrategies} from '../src/strategy-tasks.ts';
import {RunIndex,RunRecord,createRun,editRun} from '../src/run-state.ts';
import {receiverProblem,validateReceipt,authorizedStrategyWrite,callTarget,strategyEvidence,strategyPortfolios,strategyWindow,validateStrategyPlan,validateTargets} from '../src/strategy.ts';
const plan={title:'Control',strategyClass:'MyStrategy',configClass:'MyConfig',
  source:'class MyStrategy(Strategy):\n  pass\nclass MyConfig(StrategyConfig):\n  pass',config:{unknownConfigChoice:42}};

test('portfolio records retain native metrics and pending builds under their originating run',()=>{
  const metrics={filledOrders:4,statistics:{version:1,status:'not_computed',accounts:[]}};
  const saved={status:'validated',plan,bundle:{backtest:{metrics}}};
  const portfolios=strategyPortfolios({
    first:{created:'2026-10-01',input:{direction:'Original direction'},strategies:{firstBuild:saved}},
    unused:{created:'2026-11-20'},
    recent:{created:'2026-11-01',preset:'minute',input:{direction:'Liquidity'},strategies:{
      shared:{status:'backtesting',plan,end:'2026-11-15',target:'history'},
      failed:{status:'failed',error:'STRATEGY_NO_FILLS',end:'2026-11-12'},
    }},
  });
  assert.deepEqual(portfolios.map(p=>[p.runId,p.strategies.map(s=>s.id)]),[['recent',['shared','failed']],['first',['firstBuild']]]);
  const [recent,first]=portfolios;
  assert.deepEqual([recent.runPreset,recent.runDirection,first.runDirection],['minute','Liquidity','Original direction']);
  const [pending,failed]=recent.strategies;
  const [previous]=first.strategies;
  assert.deepEqual([pending.title,pending.strategyClass,pending.metrics],['Control','MyStrategy',null]);
  assert.deepEqual([failed.error,failed.metrics],['STRATEGY_NO_FILLS',null]);
  assert.deepEqual([previous.title,previous.strategyClass,previous.metrics],['Control','MyStrategy',metrics]);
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
  const previous=process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS;
  try{
    for(const seconds of ['0','1.5','2147479']){
      process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS=seconds;
      await assert.rejects(callTarget({python:'python3',targets},'history','backtest',{},new AbortController().signal),/STRATEGY_TARGET_CONFIG/);
    }
  }finally{
    if(previous===undefined)delete process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS;
    else process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS=previous;
  }
});

test('sender and receiver share the same UTF-8 and Unicode limits',()=>{
  const samples=JSON.parse(readFileSync(new URL('./strategy-limits.json',import.meta.url),'utf8'));
  for(const x of samples){
    const config={x:x.char.repeat(x.length),...(x.numbers&&{n:x.numbers})};
    const check=()=>validateStrategyPlan({...plan,title:'📈'.repeat(x.title),config});
    if(x.pass)assert.doesNotThrow(check);
    else assert.throws(check,x.title>96?/STRATEGY_TITLE_TOO_LONG/:/STRATEGY_CONFIG_TOO_LARGE/);
  }
  const source=plan.source+'\n#';
  const full=source+'中'.repeat(Math.floor((256000-Buffer.byteLength(source))/3));
  assert.doesNotThrow(()=>validateStrategyPlan({...plan,source:full}));
  assert.throws(()=>validateStrategyPlan({...plan,source:full+'中'}),/STRATEGY_SOURCE_TOO_LARGE/);
  assert.throws(()=>validateStrategyPlan({...plan,config:{x:'\ud800'}}),/STRATEGY_PLAN_INVALID/);
});

function factors(){
  const rows=Array.from({length:10},(_,i)=>({id:String(i),direction:-1,scores:{rank_ic:.5-i*.01},
    rawScores:{rank_ic:-(.5-i*.01)},confirmation:{status:'passed',scores:{rank_ic:i*.02}},
    revisions:[{name:'Signal',formula:'lag(close, 1)',inputs:{minHistory:2},code:'c'+i,
      evaluationMode:'time_series',revisionId:i+'@1'}]}));
  const ordered=rows.map(r=>r.id);
  const group={mode:'time_series',signalKind:'continuous',ordered,elites:ordered.slice()};
  return {exploratory:false,rows,elites:ordered.slice(),selection:{groups:[group]}};
}

test('preserves discovery order, includes only the chosen group and never truncates code or formulas',()=>{
  const generation=factors(),run={generations:[generation]};
  const top=strategyEvidence(run);
  assert.deepEqual(top.map(row=>row.id),['0','1','2','3','4','5','6','7']);
  assert.equal(top[0].direction,-1);
  assert.equal(top[0].revisionId,'0@1');
  assert.equal(top[0].inputs.minHistory,2);
  assert.equal(top[0].confirmation.scores.rank_ic,0);
  generation.rows[0].revisions[0].code='x'.repeat(13500);
  generation.rows[1].revisions[0].formula='x'.repeat(1600);
  generation.rows[2].confirmation.status='failed';
  generation.rows[3].revisions[0].formula='x'.repeat(13501);
  const skipped=[];
  const result=strategyEvidence(run,{},skipped);
  assert.equal(result[0].source,undefined);
  assert.deepEqual(result[0].omitted,['source']);
  assert.equal(result[0].formula,'lag(close, 1)');
  assert.equal(result[1].id,'1');
  assert.equal(result[1].formula,generation.rows[1].revisions[0].formula);
  assert.equal(result[1].source,'c1');
  assert.deepEqual(skipped,[{id:'2',reason:'MISSING_EVIDENCE'},{id:'3',reason:'FORMULA_TOO_LONG'}]);
  generation.selection.groups.push({mode:'time_series',signalKind:'binary',ordered:['9'],elites:['9']});
  generation.selection.groups[0].elites.pop();
  assert.throws(()=>strategyEvidence(run),/STRATEGY_GROUP_REQUIRED/);
  assert.deepEqual(strategyEvidence(run,{signalKind:'binary'}).map(x=>x.id),['9']);
});

const receipt={schema:3,id:'test',kind:'backtest',nautilus:'1.231.0',source:'source',strategy:{
  strategy_path:'a:S',config_path:'a:C',config:{}}};
const statistics={version:1,aggregate:null,equityReturn:null,status:'not_computed',engine:'NautilusTrader/1.231.0',accounts:[]};
function check(metrics,options={}){
  return validateReceipt({...receipt,metrics:{orders:1,positions:1,iterations:10,first:'2025-02-01',
    endExclusive:'2025-03-01',...metrics}},'backtest',receipt.id,options);
}
test('only the requested diagnostic can satisfy its audit requirement',()=>{
  const sessionAudit={version:1,status:'reconciled',calendar:'fixed',sessions:1,fills:2,
    policySha256:'a'.repeat(64),coverageSha256:'b'.repeat(64)};
  const cashAudit={version:1,status:'reconciled',scope:'simulated_equity_cash',currency:'USD',
    checkpoints:2,fills:2,openingCash:'100',closingCash:'101',chargedCommission:'0.2'};
  const required={requireCashAudit:true,requireSessionAudit:true};
  const normal={filledOrders:1,statistics};
  check({...normal,cashAudit,sessionAudit},required);
  check({...normal,cashAudit,sessionAudit:{...sessionAudit,sessions:4096}},required);
  assert.throws(()=>check({...normal,cashAudit,sessionAudit:{...sessionAudit,sessions:4097}},required),/STRATEGY_RECEIPT_INVALID/);
  const daily={samples:[{atNs:'1',closingCash:'101',netReturn:.01}],mean:.01,sampleStdDev:null,
    annualizedSharpe:null,periodsPerYear:252,riskFreeRate:0};
  check({...normal,cashAudit:{...cashAudit,daily},sessionAudit},required);
  const firstOpenPosition={atNs:'1',instrument:'ABC.SIP',side:'LONG',quantity:'4'};
  check({...normal,cashAudit:{...cashAudit,firstOpenPosition}});
  assert.throws(()=>check({...normal,cashAudit:{...cashAudit,firstOpenPosition,daily}}),/STRATEGY_RECEIPT_INVALID/);
  const execution={maxQuoteAgeSeconds:1,matchedFills:2,pnl:{
    midpoint:'1.3',spreadCost:'0.1',fillVsQuoteCost:'0',roundingCost:'0',beforeFees:'1.2',net:'1'}};
  check({...normal,cashAudit:{...cashAudit,daily,execution}});
  check({...normal,cashAudit:{...cashAudit,daily,execution:{...execution,sellIocs:[{
    instrument:'A.XSIM',orderId:'exit',createdNs:'3',submittedNs:'4',terminal:true,
    quantity:'10',filled:'0',limit:'9.99',status:'CANCELED',quote:null,
  }],buyIocs:[{
    instrument:'A.XSIM',orderId:'buy',createdNs:'1',submittedNs:'2',terminal:true,
    quantity:'10',filled:'0',limit:'9.99',status:'CANCELED',
    quote:{eventNs:'1',receiptNs:'2',bid:'9.98',ask:'10.00',bidSize:'8',askSize:'15'},
  }]}}});
  check({...normal,cashAudit:{...cashAudit,daily,execution:{...execution,freshAtFill:2,expiredSubmissionQuotes:1}}});
  for(const counts of [{freshAtFill:3},{expiredSubmissionQuotes:2}]){
    assert.throws(()=>check({...normal,cashAudit:{...cashAudit,daily,
      execution:{maxQuoteAgeSeconds:1,matchedFills:1,...counts}}}),/STRATEGY_RECEIPT_INVALID/);
  }
  const side={spreadCost:'0.05',fillVsQuoteCost:'0'};
  const bySide={buy:side,sell:side};
  const timed={...daily,samples:[{...daily.samples[0],atNs:'4',fills:2,fillTimeNs:['1','3']}]};
  check({...normal,cashAudit:{...cashAudit,daily:timed,execution:{...execution,bySide}}});
  check({...normal,cashAudit:{...cashAudit,execution,daily:{...daily,samples:[{...timed.samples[0],
    execution:{midpoint:'1.3',spreadCost:'0.1',fillVsQuoteCost:'0',roundingCost:'0',commission:'0.2'}}]}}});
  assert.throws(()=>check({...normal,cashAudit:{...cashAudit,daily:timed,
    execution:{maxQuoteAgeSeconds:1,matchedFills:1,bySide}}}),/STRATEGY_RECEIPT_INVALID/);
  timed.samples[0].fillTimeNs=['3','2'];
  assert.throws(()=>check({...normal,cashAudit:{...cashAudit,daily:timed}}),/STRATEGY_RECEIPT_INVALID/);
  check({...normal,cashAudit:{...cashAudit,daily,execution:{maxQuoteAgeSeconds:1,matchedFills:1}}});
  assert.throws(()=>check({...normal,cashAudit:{...cashAudit,daily,execution:{...execution,matchedFills:1}}}),
    /STRATEGY_RECEIPT_INVALID/);
  check({...normal,cashAudit:{...cashAudit,daily:{...daily,samples:[
    {...daily.samples[0],fills:2,buyDebit:'50.10',saleCredit:'51.10'}]}},sessionAudit},required);
  const checkDays=(days:number)=>{
    const samples=Array.from({length:days},(_,i)=>({...daily.samples[0],atNs:String(BigInt(i)*86_400_000_000_000n+1n)}));
    check({...normal,cashAudit:{...cashAudit,checkpoints:days+1,daily:{...daily,samples}}});
  };
  checkDays(4096);
  assert.throws(()=>checkDays(4097),/STRATEGY_RECEIPT_INVALID/);
  assert.throws(()=>check({...normal,cashAudit:{...cashAudit,checkpoints:3,daily}}),/STRATEGY_RECEIPT_INVALID/);
  assert.throws(()=>check({...normal,secretOutput:'private'}),/STRATEGY_RECEIPT_INVALID/);
  for(const extra of [{cashAudit},{sessionAudit},{cashAudit,sessionAudit:{...sessionAudit,coverageSha256:'bad'}}]){
    assert.throws(()=>check({...normal,...extra},required),/STRATEGY_RECEIPT_INVALID/);
  }
  assert.throws(()=>check({...normal,settlementAudit:{status:'covered'}}),/STRATEGY_RECEIPT_INVALID/);
  const zero={filledOrders:0,statistics,iterations:1,disposition:'completed_no_fills'};
  assert.throws(()=>check(zero),/STRATEGY_RECEIPT_INVALID/);
  check(zero,{allowZeroFills:true});
  assert.throws(()=>check({...zero,iterations:0},{allowZeroFills:true}),/STRATEGY_RECEIPT_INVALID/);
  const terminalReceipt={version:1,flat:true,openPositions:[],allOrdersTerminal:true,orders:[{terminal:true,fills:[{}]}]};
  const diagnostic={filledOrders:1,orders:1,terminalReceipt};
  check(diagnostic,{includeTerminalReceipt:true});
  assert.throws(()=>check(diagnostic),/STRATEGY_RECEIPT_INVALID/);
  assert.throws(()=>check({...diagnostic,statistics},{includeTerminalReceipt:true}),/STRATEGY_RECEIPT_INVALID/);
  assert.throws(()=>check({...diagnostic,terminalReceipt:{...terminalReceipt,flat:false}},{includeTerminalReceipt:true}),/STRATEGY_RECEIPT_INVALID/);
});

test('receiver issues are limited to structured codes for the expected operation',()=>{
  assert.equal(receiverProblem('backtest','No executed orders in backtest'),'STRATEGY_BACKTEST_FAILED');
  for(const code of ['STRATEGY_NO_FILLS','STRATEGY_CASH_AUDIT_MISSING','STRATEGY_SESSION_AUDIT_MISSING','STRATEGY_RECEIVER_TIMEOUT']){
    const line=JSON.stringify({stage:'backtest',code});
    assert.equal(receiverProblem('backtest',line),code);
    assert.equal(receiverProblem('stage',line),'STRATEGY_STAGE_UNKNOWN');
  }
  assert.equal(receiverProblem('backtest','{"stage":"backtest","code":"secret"}'),'STRATEGY_BACKTEST_FAILED');
});

test('statistics preserve account scope and disabled analysis, without an aggregate equity return',()=>{
  const ui={t:k=>k,number:String,table:(_,rows)=>rows,detailPanel:(title,rows)=>({title,rows}),lang:'zh-CN'};
  const currencies=[{currency:'USD',openingBalance:'1000',closingBalance:'900',balanceChange:'-100',realizedPnl:'0',
    openPositions:1,inventory:[{instrument:'A',quantity:'1',value:'100',side:'bid',price:'100',atNs:'123000000'}],
    returns:{samples:1,mean:.1,source:'position.realized_return',frequency:'closed_position',annualization:null}}];
  const accounts=['A','B'].map(account=>({account,venues:[account+'X'],currencies}));
  const computed={...statistics,status:'computed',accounts};
  check({filledOrders:1,statistics:computed});
});

test('a single SQLite claim binds a build to its research and pins the destination before dispatch',async()=>{
  const session=new Store(':memory:',[]);
  try{
    const root=session;
    const run={id:randomUUID(),preset:'minute',created:'2025-01-01',current:1,status:'completed',input:{end:'2025-01-01',direction:'test',horizon:1},generations:[factors()]};
    const other={...run,id:randomUUID()};
    for(const r of [run,other])await root.commit(tx=>createRun(tx,r),ctx);
    const target={id:'receiver',kind:'local',profile:'/example',label:'History',roles:['backtest','deploy']};
    const settings={python:'unused',targets:[target]};
    let asks=0;
    const tasks=createStrategyTasks({stateDir:'unused',nautilusSettings:async()=>settings},async()=>{asks++;throw Error('No model in this test');});
    const api={root,ctx,run,...tasks,settings,model:async()=>({connection:'api-key',model:'test',serviceTier:null,effort:'low'})};
    const raw={action:'build',id:randomUUID(),target:target.id,brief:'  sample ',start:'2025-02-01',end:'2025-03-01'};
    const pending=await Promise.all([1,2,3].map(()=>submitStrategy({...api,raw})));
    assert.deepEqual(pending.map(r=>r.status).sort(),[200,200,202]);
    const entries=(await session.snapshot(RunIndex,ctx)).runs;
    assert.equal(entries[run.id].hasStrategies,true);
    assert.ok(!entries[other.id].hasStrategies);
    const offline={...api,settings:{...settings,targets:[]},model:async()=>{throw Error('Disabled');}};
    assert.equal((await submitStrategy({...offline,raw:{...raw,brief:'sample'}})).status,200);
    assert.equal((await submitStrategy({...offline,raw,run:other})).status,409);
    assert.equal((await submitStrategy({...offline,raw:{...raw,brief:'changed'}})).status,409);
    const key={runId:run.id,id:raw.id,target:target.id,targetDigest:targetDigest(settings,target)};
    target.label='Display only';
    assert.equal(targetDigest(settings,target),key.targetDigest);
    target.requireCashAudit=true;
    assert.notEqual(targetDigest(settings,target),key.targetDigest);
    const runtime={commit:root.commit.bind(root),signal:new AbortController().signal,snapshot:session.snapshot.bind(session)};
    await tasks.StrategyBuild.phases.plan({input:key},runtime,ctx);
    const read=async()=>(await session.snapshot(RunRecord,run.id,ctx)).strategies[raw.id];
    assert.equal(asks,0);
    assert.equal((await read()).error,'STRATEGY_TARGET_CHANGED');
    await root.commit(async tx=>{
      const item=(await editRun(tx,run.id)).strategies[raw.id];
      item.status='validated';item.bundle={id:raw.id,plan};delete item.error;
    },ctx);
    const push={action:'push',id:raw.id,target:target.id};
    assert.equal((await submitStrategy({...api,raw:push})).status,202);
    await root.commit(async tx=>{(await editRun(tx,run.id)).strategies[raw.id].deployments.receiver.dispatchedAt=123;},ctx);
    await tasks.StrategyPush.phases.stage({input:key},runtime,ctx);
    const retry=await submitStrategy({...offline,raw:push});
    assert.equal(retry.status,200);
    assert.equal(retry.body.status,'unknown');
    assert.equal(retry.body.error,'STRATEGY_STAGE_UNKNOWN');
  }finally{await session.close(ctx);}
});

test('orphaned builds stop waiting and interrupted deployments preserve uncertainty after dispatch',async()=>{
  const session=new Store(':memory:',[]);
  const id=randomUUID();
  try{
    const run={id,preset:'minute',created:'2025-01-01',current:1,status:'completed',input:{direction:'x'},strategies:{
      build:{status:'generating',task:912,deployments:{}},
      stage:{status:'validated',task:913,deployments:{
        before:{status:'pushing',task:914},after:{status:'pushing',task:915,dispatchedAt:0},
      }},
    }};
    await session.commit(async tx=>{
      await createRun(tx,run);
      (await tx.edit(RunIndex)).runs[id].hasStrategies=true;
    },ctx);
    assert.ok(hasPendingStrategies(run));
    await session.commit(tx=>reconcileStrategies(tx),ctx);
    const saved=await session.snapshot(RunRecord,id,ctx);
    assert.ok(!hasPendingStrategies(saved));
    assert.equal(saved.strategies.build.error,'TASK_ORPHANED');
    const {before,after}=saved.strategies.stage.deployments;
    assert.equal(before.status,'failed');
    assert.equal(after.status,'unknown');
    assert.equal(after.error,'STRATEGY_STAGE_UNKNOWN');
    await session.commit(tx=>reconcileStrategies(tx,id),ctx);
    assert.deepEqual(await session.snapshot(RunRecord,id,ctx),saved);
  }finally{await session.close(ctx);}
});

test('SQLite workflow builds, records one dispatch and returns the same receipt on retry with mocked model and receiver',{timeout:5000},async()=>{
  const id=randomUUID(),run={id:randomUUID(),preset:'minute',created:'2025-01-01',current:1,status:'completed',
    input:{end:'2025-01-01',direction:'Fixture',horizon:1},generations:[factors()]};
  const target={id:'receiver',kind:'local',profile:'/unused',label:'History',roles:['backtest','deploy']};
  const settings={python:'unused',targets:[target],targetsRevision:2};
  const calls=[];
  const build={action:'build',target:target.id,id,start:'2025-02-01',end:'2025-03-01'};
  const stage={action:'push',target:target.id,id};
  const tasks=createStrategyTasks({stateDir:'unused',nautilusSettings:async()=>settings},
    async(_api,_ctx,_key,prompt)=>{
      calls.push('model');
      assert.match(prompt,/0@1/);
      assert.match(prompt,/inherited methods.*\b_start\b.*\bon_start\b/);
      assert.match(prompt,/release net sales once.*settlement schedule.*lifetime purchase cap/);
      assert.match(prompt,/receiver bound each replay.*trading holidays separate from settlement holidays/);
      assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)!).executionWindow,strategyWindow(run,build));
      return JSON.stringify(plan);
    },async(_settings,_target,operation,payload)=>{
      calls.push(operation);
      const module='alpha_strategy_'+id.replaceAll('-','');
      if(operation==='backtest'){
        assert.deepEqual(payload.plan,plan);
        return {...receipt,id,source:plan.source,strategy:{strategy_path:module+':MyStrategy',config_path:module+':MyConfig',config:plan.config},
          metrics:{filledOrders:1,statistics}};
      }
      const state=await read();
      assert.equal(typeof state.deployments.receiver.dispatchedAt,'number');
      assert.equal(payload.bundle.researchRun,run.id);
      assert.equal(payload.bundle.schema,3);
      assert.equal(payload.bundle.sourceCandidates[0],'0@1');
      return {kind:'stage',schema:3,id,nautilus:'1.231.0',instance:target.id,status:'staged',activated:false};
    });

  const h=new Store(':memory:',[tasks.StrategyBuild,tasks.StrategyPush]);
  const read=async()=>(await h.snapshot(RunRecord,run.id,ctx)).strategies[id];
  try{
    const root=h;
    await root.commit(tx=>createRun(tx,run),ctx);
    const api={root,ctx,run,...tasks,settings,model:async()=>({connection:'api-key',model:'test',serviceTier:null,effort:'low'})};
    assert.equal((await submitStrategy({...api,raw:build})).status,202);
    h.resume();
    await h.waitForJob((await read()).task,ctx);
    const record=await read();
    assert.equal(record.status,'validated');
    assert.equal(record.targetsRevision,2);
    assert.equal((await submitStrategy({...api,raw:stage})).status,202);
    h.resume();
    await h.waitForJob((await read()).deployments.receiver.task,ctx);
    const offline={...api,settings:{python:'unused',targets:[]},model:async()=>{throw Error('Offline');}};
    const prior=await submitStrategy({...offline,raw:build});
    assert.deepEqual(prior.body,{id,status:'validated'});
    const staged=await submitStrategy({...offline,raw:stage});
    assert.equal(staged.status,200);
    assert.equal(staged.body.receipt.activated,false);
    assert.deepEqual(calls,['model','backtest','stage']);
  }finally{await h.close(ctx);}
});
