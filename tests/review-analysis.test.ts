import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Report} from '../src/performance.ts';
import {decisionPrompt,diagnosisPrompt,hasDailyActivity,questionPrompt,reviewContext,validateAnswer,validateDecisions,validateDiagnosis} from '../src/review-analysis.ts';

const time=(day:number)=>new Date(Date.UTC(2026,10,day)).toISOString();
function report(account:string,days:number[],outcomes:string[]):Report {
  return {
    id:account==='A'?'00000000-0000-4000-8000-000000000001':'00000000-0000-4000-8000-000000000002',
    sessionId:'00000000-0000-4000-8000-000000000003',accountId:account,strategyId:'Trend-'+account,
    mode:'paper',asOf:time(days.at(-1)!),parameters:{'止损/bps':25},currencies:[],balances:[],
    positions:days.map((day,i)=>({id:'position-'+day,instrument:'BTC-PERP',side:'LONG',opened:time(day),closed:time(day),
      quantity:'0',peakQuantity:'1',realizedPnl:outcomes[i],tradeIds:['trade-'+day]})),
    fills:days.map(day=>({time:time(day),tradeId:'trade-'+day,orderId:'order-'+day,positionId:'position-'+day,
      instrument:'BTC-PERP',side:'SELL',quantity:'1',price:'100',currency:'USD',commission:'0.25 USD',liquidity:'TAKER'})),
  };
}

test('compares each account in the same observed interval and preserves the fee currency',()=>{
  const first=report('A',[1,2,3,4],['-90 USD','-4 USD','15 EUR','2 USD']);
  const second=report('B',[2,4,5],['12 USD','8 USD','-100 USD']);
  first.fills[0].commission='-0.01 ETH';
  const context=reviewContext([first,second],'检查交易成本');
  assert.equal(context.language,'zh-CN');
  assert.equal(Date.parse(context.commonWindow!.start),Date.parse(time(2)));
  assert.equal(Date.parse(context.commonWindow!.end),Date.parse(time(4)));
  const [a,b]=context.reports;
  assert.equal(a.fills[0].commission,'-0.01 ETH');
  assert.equal(b.positions[0].realizedPnl,'12 USD');
  assert.equal(a.parameters[0].ref,first.id+'/parameter/'+encodeURIComponent('止损/bps'));
  assert.match(diagnosisPrompt(context),/检查交易成本/);
  assert.equal(reviewContext([first,report('B',[8],['1 USD'])],'').commonWindow,null);
});

test('requires grounded observations and accepts only the decisions supported by the records',()=>{
  const source=report('A',[3],['-2 USD']);
  const context=reviewContext([source],'','en');
  const refs=[context.reports[0].parameters[0].ref];
  const finding={observation:'One reported close',refs:[source.id],uncertainty:'One observation'};
  const diagnosis=validateDiagnosis({findings:[finding]},context);
  const [label,reportData]=diagnosisPrompt(context).split('\n');
  const decisionText=decisionPrompt(context,diagnosis);
  assert.deepEqual(Object.keys(JSON.parse(reportData)).slice(-2),['language','objective']);
  const [row]=JSON.parse(reportData).reports;
  assert.ok(!decisionText.includes(source.id));
  assert.deepEqual(JSON.parse(decisionText.split('\n').at(-1)!).findings[0].refs,[row.ref]);
  assert.deepEqual(validateDiagnosis({findings:[{...finding,refs:[row.ref]}]},context),diagnosis);
  assert.ok(decisionText.startsWith(label+'\n'+reportData+'\n'));
  assert.match(decisionText,/One reported close/);
  const change={action:'adjust',refs,reason:'Test the reported stop',uncertainty:'One outcome',nextStep:'Compare an adjacent setting on held-out data'};
  const decisions={strategy:{...change,action:'keep'},portfolio:{...change,action:'insufficient'},parameters:change};
  assert.deepEqual(validateDecisions(decisions,context),decisions);
  assert.deepEqual(validateDecisions({parameters:{...change,refs:[row.parameters[0].ref]}},context),{parameters:change});
  assert.throws(()=>validateDiagnosis({findings:[{...finding,refs:[source.id+'/fill/missing']}]},context),/MODEL_FORMAT/);
  assert.throws(()=>validateDecisions({...decisions,parameters:{...change,refs:[refs[0],refs[0]]}},context),/MODEL_FORMAT/);
  assert.throws(()=>validateDecisions({...decisions,parameters:{...change,action:'deploy'}},context),/MODEL_FORMAT/);
  assert.deepEqual(validateDecisions({parameters:change},context),{parameters:change});
  assert.deepEqual(validateDecisions({},context),{});
});

test('reused order and trade IDs at distinct times have independent review references',()=>{
  const source=report('A',[1,2,3],['1 USD','2 USD','3 USD']);
  const [first,second]=source.fills;
  Object.assign(second,{tradeId:first.tradeId,orderId:first.orderId});
  const context=reviewContext([source],'Compare the two executions');
  const {fills}=context.reports[0];
  assert.notEqual(fills[0].ref,fills[1].ref);
  assert.equal(fills[2].ref,source.id+'/fill/BTC-PERP/order-3/trade-3');
  const [a,b]=JSON.parse(questionPrompt(context).split('\n').at(-1)!).reports[0].fills;
  assert.deepEqual(validateAnswer({answer:'Two executions',refs:[b.ref,a.ref]},context).refs,
    [fills[1].ref,fills[0].ref]);
});

test('review row selections recover stored sources without altering prose, amounts or timestamps',()=>{
  const first=report('A',[1],['-0.00000001 USD']);
  const repeat={...first,id:'00000000-0000-4000-8000-000000000007'};
  const context=reviewContext([first,repeat],'What did the two reports record?','en');
  const prompt=questionPrompt(context);
  const {reports:[a,b],feeTotals:[group]}=JSON.parse(prompt.split('\n').at(-1)!);
  assert.ok(![first.id,repeat.id,first.sessionId].some(id=>prompt.includes(id)));
  assert.deepEqual(group.sourceReportIds,[a.ref,b.ref]);
  assert.equal(a.positions[0].realizedPnl,first.positions[0].realizedPnl);
  assert.equal(a.fills[0].time,first.fills[0].time);
  const answer='Account A, position 1, reported -0.00000001 USD.';
  assert.deepEqual(validateAnswer({answer,refs:[group.ref]},context),{answer,refs:[first.id+'/fee-total']});
  assert.deepEqual(validateAnswer({answer,refs:[a.positions[0].ref,b.ref]},context),{
    answer,refs:[context.reports[0].positions[0].ref,repeat.id],
  });
  for(const refs of [[a.ref],[group.ref,group.ref],[group.ref,'9999'],[group.ref,first.id],[a.sessionId,b.ref]])
    assert.throws(()=>validateAnswer({answer,refs},context),/MODEL_FORMAT/);
});

test('keeps overlapping captures and modes separate, samples native fills, and exposes empty coverage',()=>{
  const paper=report('A',[2,3],['2 USD','-5 USD']);
  paper.fills=Array.from({length:160},(_,i)=>({...paper.fills[1],tradeId:'成交/'+i,commission:i+' USD'}));
  const live={...paper,id:'00000000-0000-4000-8000-000000000004',mode:'live' as const,fills:paper.fills.slice(0,3)};
  const repeat={...paper,id:'00000000-0000-4000-8000-000000000005'};
  const empty={...paper,id:'00000000-0000-4000-8000-000000000006',positions:[],fills:[]};
  const context=reviewContext([paper,repeat,live,empty],'');
  assert.equal(context.commonWindow,null);
  assert.deepEqual(context.reports.map(row=>[row.ref,row.mode,row.fillCount]),[
    [paper.id,'paper',160],[repeat.id,'paper',160],[live.id,'live',3],[empty.id,'paper',0],
  ]);
  assert.equal(context.reports[3].observed,null);
  const sample=context.reports[0];
  assert.equal(sample.fillCount,160);
  assert.ok(sample.fills.length<10);
  const largest=sample.fills.find(fill=>fill.commission==='159 USD')!;
  assert.equal(largest.tradeId,'成交/159');
  assert.equal(largest.ref,[paper.id,'fill','BTC-PERP','order-3',encodeURIComponent(largest.tradeId)].join('/'));
  assert.doesNotThrow(()=>validateDiagnosis({findings:[{observation:'Largest fee',refs:[largest.ref],uncertainty:'No benchmark'}]},context));
});

test('shows execution mix on a common instrument and retains each strategy’s open direction',()=>{
  const a=report('A',[1,2,3,4],['1 USD','2 USD','3 USD','4 USD']);
  const b=report('B',[2,3,5],['-1 USD','-2 USD','-3 USD']);
  const instrument='BTC/USD.PERP';
  for(const r of [a,b]){
    for(const fill of r.fills)fill.instrument=instrument;
    for(const p of r.positions)p.instrument=instrument;
    Object.assign(r.positions.at(-1)!,{closed:null,quantity:'1',side:r===a?'LONG':'SHORT'});
  }
  a.fills[0].liquidity='MAKER';a.fills[1].liquidity='NO_LIQUIDITY_SIDE';a.fills[2].liquidity='MAKER';
  const context=reviewContext([a,b],'');
  const [long,short]=context.reports.map(r=>r.instruments.find(x=>x.instrument===instrument)!);
  assert.deepEqual([long.fillCount,long.makerFills,long.takerFills],[4,2,1]);
  assert.deepEqual(long.window,{fillCount:3,makerFills:1,takerFills:1});
  assert.deepEqual(short.window,{fillCount:2,makerFills:0,takerFills:2});
  assert.deepEqual([long.openLong,long.openShort,short.openLong,short.openShort],[1,0,0,1]);
  assert.equal(long.ref,a.id+'/instrument/'+encodeURIComponent(instrument));
  assert.doesNotThrow(()=>validateDiagnosis({findings:[{observation:'Opposite open directions',refs:[long.ref,short.ref],uncertainty:'No weights supplied'}]},context));
});

test('daily review deduplicates overlapping snapshots at Shanghai midnight and keeps the native source',()=>{
  const period={date:'2026-11-25',start:'2026-11-24T16:00:00.000Z',end:'2026-11-25T16:00:00.000Z'};
  const after=report('A',[24,25,26],['-999 USD','-0.00000001 USD','800 USD']);
  after.asOf='2026-11-25T16:05:00.000Z';
  after.coverageStart=period.start;
  const times=['2026-11-24T15:59:59.999999999Z',period.start,period.end];
  for(const [i,p] of after.positions.entries())p.opened=p.closed=after.fills[i].time=times[i];
  after.parameters={afterCutoff:999};
  after.fills[1].commission='0.00000001 ETH';
  const earlier=structuredClone(after);
  earlier.id='00000000-0000-4000-8000-000000000099';
  after.positions[1].openingTradeId=earlier.positions[1].tradeIds[0];
  after.positions[1].tradeIds=['exit-only'];after.positions[1].id='NETTING-CYCLE-SNAPSHOT';
  earlier.asOf='2026-11-25T15:59:59.999999999Z';earlier.parameters={lookback:5};
  const last=earlier.asOf;
  earlier.fills.push({...earlier.fills[1],tradeId:'archived',time:last,commission:'-0.00000002 ETH'});
  earlier.positions.push({...earlier.positions[1],id:'archived',opened:last,closed:last,tradeIds:['archived'],realizedPnl:'0.00000002 USD'});
  const carry={...after.positions[0],id:'overnight',opened:time(24),closed:time(27),tradeIds:['carry-open'],realizedPnl:'90000 PRIVATE',peakQuantity:'1234567'};
  after.positions.push(carry);
  assert.equal(hasDailyActivity({...after,fills:[],positions:[carry]},period),true);
  assert.equal(hasDailyActivity({...after,fills:[],positions:[after.positions[2]]},period),false);
  assert.equal(hasDailyActivity({...after,coverageStart:period.end},period),false);
  const context=reviewContext([earlier,after],'','zh-CN',period);
  assert.deepEqual(context.period,period);
  assert.equal(context.reports.length,1);
  const [day]=context.reports;
  assert.equal(day.fillCount,2);assert.equal(day.closedPositionCount,2,'renamed NETTING snapshot represents the original cycle');assert.equal(day.openPositionCount,1);
  assert.equal(day.hasDayCapture,true);
  assert.deepEqual(day.currencies,[]);
  assert.equal(day.fills.find(f=>f.tradeId==='archived')!.commission,'-0.00000002 ETH');
  assert.equal(day.parameters[0].ref,earlier.id+'/parameter/lookback');
  assert.equal(day.fills.find(f=>f.tradeId==='archived')!.ref.split('/')[0],earlier.id);
  assert.equal(day.carriedPositions![0].id,'overnight');
  assert.doesNotMatch(JSON.stringify(day),/90000 PRIVATE|1234567|afterCutoff|800 USD|-999 USD/);
  const partial=reviewContext([earlier],'','zh-CN',period).reports[0];
  assert.equal(partial.openPositionCount,null);
  assert.equal(partial.instruments[0].openLong,null);
});

test('combined fees deduplicate before sampling, separate currencies and modes, and expose conflict and missing counts',()=>{
  const a=report('A',[2],['0 USD']);
  const fees=['-0.2 USD','0.3 USD','0 EUR','1 YEN','2 ETH','3 BTC','4 CHF','bad',null,'80 USD'];
  a.fills=fees.map((commission,i)=>({...a.fills[0],tradeId:'id-'+i,commission}));
  const b=structuredClone(a);b.id+='-repeat';b.fills.at(-1)!.commission='90 USD';
  b.fills.push({...b.fills[0],time:time(1),commission:'1 USD'});
  const real={...a,id:'live',mode:'live' as const};
  const result=reviewContext([a,b,real],'What were the CHF commissions?');
  assert.equal(result.feeTotals.length,2);
  const [paper,live]=result.feeTotals;
  assert.deepEqual([paper.fillCount,paper.known,paper.duplicateCount,paper.missing,paper.invalid,paper.conflicts],[11,8,10,1,1,1]);
  assert.deepEqual(paper.currencies,[]);
  assert.deepEqual(live.currencies,[]);
  assert.equal(result.reports[0].invalidCommissionCount,1);
  assert.equal(result.reports[0].missingCommissionCount,1);
});

test('passes through a single native daily total without recalculating it from sampled fills',()=>{
  const snapshot=report('A',[2],['1 USD']);
  snapshot.coverageStart=time(2);
  snapshot.asOf=time(3);
  snapshot.currencies=[{currency:'USD',realizedPnl:'1',maxDrawdown:'0',closedCount:1,winRate:1,
    profitFactor:null,fees:'0.250000',curve:[]}];
  const period={start:time(2),end:time(3)};
  const context=reviewContext([snapshot],'','en',period);
  assert.equal(context.reports[0].currencies[0].fees,'0.250000');
  assert.equal(context.feeTotals[0].currencies[0].total,'0.250000');
  snapshot.fills.push({...snapshot.fills[0],time:period.end});
  assert.deepEqual(reviewContext([snapshot],'','en',period).reports[0].currencies,[]);
});

test('an earlier opening does not enlarge coverage, manual endpoints are inclusive to a nanosecond',()=>{
  const a=report('A',[10,11],['1 USD','2 USD']);a.coverageStart=time(10);
  a.positions[0].opened=time(1);
  const b=report('B',[2,3],['1 USD','2 USD']);b.coverageStart=time(2);
  assert.equal(reviewContext([a,b],'').commonWindow,null);
  b.asOf='2026-11-09T23:59:59.999999999Z';
  assert.equal(reviewContext([a,b],'').commonWindow,null);
  b.asOf=time(10);
  const context=reviewContext([a,b],'');
  assert.equal(context.commonWindow!.start,context.commonWindow!.end);
  assert.equal(context.reports[0].instruments[0].window!.fillCount,1);
  assert.equal(context.reports[1].instruments[0].window!.fillCount,0);
  const noHistory={...a,coverageStart:undefined,fills:[],positions:[{...a.positions[0],closed:null}]};
  assert.equal(reviewContext([noHistory],'').commonWindow,null);
});
