import test from 'node:test';
import assert from 'node:assert/strict';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {createSession,MemoryStorage} from '@earendil-works/pi-durable';
import {FactorIndex,FactorRecord,type FactorEntry} from '../src/factor-library.ts';
import {installPublicFactors,publicFactorPins,resolveLibraryParents} from '../src/factor-parents.ts';

const local:FactorEntry={
  id:'local:previous:0.0@1',revisionId:'0.0@1',runId:'previous',candidateId:'0.0',origin:'local',
  operator:'factor-seed',parentRevisionIds:[],stage:'generation',name:'Observed close',hypothesis:'A higher close predicts a higher return.',
  formula:'close',code:'def factor(df):\n    return df["close"]',inputs:{fields:['close']},evaluationMode:'time_series',
  validation:'eligible',evaluation:{runId:'previous',scope:{featureColumns:['open','close']},scores:{ic:0.1}},
};

test('installing public factors repeatedly retains executable, versioned local snapshots without scores',async()=>{
  const session=createSession(new MemoryStorage());
  try{
    await session.commit(installPublicFactors,ctx);
    await session.commit(installPublicFactors,ctx);
    const ids=Object.keys((await session.snapshot(FactorIndex,ctx))!.entries);
    assert.deepEqual(ids.sort(),publicFactorPins.map(pin=>pin.id).sort());
    for(const pin of publicFactorPins){
      const stored=await session.snapshot(FactorRecord,pin.id,ctx);
      assert.ok(stored?.source);
      assert.match(pin.id,/^public:alpha\d+:[0-9a-f]{64}$/);
      assert.deepEqual(stored,{...pin,validation:'eligible'});
      assert.equal(stored.source.version,'arXiv:1601.00991v1');
      assert.match(stored.code,/def factor\(df\)/);
      assert.equal(stored.evaluation,undefined);
    }
  }finally{await session.close(ctx);}
});

test('Alpha #41 requires native VWAP while an OHLC-only snapshot can still supply Alpha #101',async()=>{
  const pins=publicFactorPins.map(pin=>({...pin,validation:'eligible' as const}));
  const ids=pins.map(pin=>pin.id);
  const ohlc=['open','high','low','close'];
  const pool=await resolveLibraryParents(pins,ids,{featureColumns:[...ohlc,'volume']});
  assert.deepEqual(pool.eligible.map(pin=>pin.name),['Alpha #101']);
  assert.deepEqual(pool.skipped,[{id:pins.find(pin=>pin.name==='Alpha #41')!.id,reason:'The snapshot lacks native fields vwap.'}]);
  const withVwap=await resolveLibraryParents(pins,ids,{featureColumns:[...ohlc,'vwap']});
  assert.deepEqual(withVwap.eligible.map(pin=>pin.name).sort(),['Alpha #101','Alpha #41']);
  assert.deepEqual(withVwap.skipped,[]);
});

test('the parent pool preserves order, checks available modes and reads prior evidence without changing it',async()=>{
  const pin:FactorEntry={...publicFactorPins[0],validation:'eligible'};
  const entries=[local,undefined,pin,local], prior=structuredClone(entries);
  const requested=[local.id,'local:missing:0.0@1',pin.id,local.id];
  const checked:string[]=[];
  const pool=await resolveLibraryParents(entries,requested,{
    featureColumns:['open','high','low','close'],rows:120,labelRows:100,decisionLabelRows:90,decisionIntervalSeconds:60,
  },async(entry,mode)=>{
    checked.push(entry.id+'/'+mode);
    return mode==='cross_sectional'?{failure:'INSUFFICIENT_INPUT_COVERAGE',detail:'Only one instrument.'}:{};
  });
  assert.deepEqual(pool.eligible,[local,pin]);
  assert.deepEqual(pool.modesById,{[local.id]:['time_series'],[pin.id]:['time_series']});
  assert.deepEqual(pool.skipped,[{id:requested[1],reason:'Revision is unavailable.'}]);
  assert.deepEqual(checked,[local.id+'/time_series',pin.id+'/time_series',pin.id+'/cross_sectional']);
  assert.deepEqual(entries,prior);
});

test('drafts, missing native fields, mode mismatches and incomplete public references give skip reasons',async()=>{
  const cases:[Partial<FactorEntry>,RegExp][]=[
    [{validation:'draft'},/draft/],
    [{inputs:{fields:['bid','ask']}},/lacks native fields bid, ask/],
    [{evaluationMode:'cross_sectional'},/requires cross_sectional/],
    [{inputs:undefined,evaluation:undefined},/unknown/],
    [{inputs:{minHistory:61}},/history of 61/],
    [{origin:'public',source:undefined},/versioned source/],
    [{...publicFactorPins[0],code:'See source for details'},/recorded factor/],
  ];
  const entries=cases.map(([patch],index)=>({...local,...patch,id:'case-'+index}));
  const pool=await resolveLibraryParents(entries,entries.map(x=>x.id),{
    featureColumns:['close'],evaluationMode:'time_series',rows:60,
  },async()=>assert.fail('Rejected parents do not reach preflight'));
  assert.deepEqual(pool.eligible,[]);
  assert.deepEqual(pool.skipped.map(x=>x.id),entries.map(x=>x.id));
  pool.skipped.forEach((item,index)=>assert.match(item.reason,cases[index][1]));
});

test('historical revisions with undeclared fields require the complete original input schema',async()=>{
  const old={...local,inputs:undefined};
  const inspect=(columns:string[])=>resolveLibraryParents([old],[old.id],{featureColumns:columns});
  assert.deepEqual((await inspect(['close'])).eligible,[]);
  assert.match((await inspect(['close'])).skipped[0].reason,/lacks native fields open/);
  assert.deepEqual((await inspect(['open','close','extra'])).eligible,[old]);
});

test('timed input requirements use current snapshot preflight and an unavailable check leaves other parents usable',async()=>{
  const checked={...local,inputs:{fields:['close'],minHistory:5,maxAgeSeconds:3}};
  const other={...local,id:'local:another:0.0@1'};
  for(const preflight of [
    undefined,
    async(entry:FactorEntry)=>entry===checked?{failure:'INSUFFICIENT_INPUT_COVERAGE',detail:'Only 10% meet maxAgeSeconds.'}:{},
    async(entry:FactorEntry)=>{if(entry===checked)throw Error('worker offline');return {};},
  ]){
    const pool=await resolveLibraryParents([checked,other],[checked.id,other.id],{featureColumns:['close'],rows:80},preflight);
    assert.deepEqual(pool.eligible,[other]);
    assert.equal(pool.skipped[0].id,checked.id);
    assert.match(pool.skipped[0].reason,/Preflight is unavailable|INSUFFICIENT_INPUT_COVERAGE|could not be checked/);
  }
  const controller=new AbortController();
  await assert.rejects(resolveLibraryParents([checked],[checked.id],{featureColumns:['close']},async()=>{
    controller.abort();
    throw Error('check interrupted');
  },controller.signal),{name:'AbortError'});
});

test('declared decision metadata does not require native data columns',async()=>{
  const good:FactorEntry={...local,evaluationMode:'cross_sectional',inputs:{fields:['ts','instrument','close']}};
  const bad:FactorEntry={...good,id:'local:absent-field:0.1@1',inputs:{fields:['ts','absent']}};
  const pool=await resolveLibraryParents([good,bad],[good.id,bad.id],{
    evaluationMode:'cross_sectional',featureColumns:['close'],
  });
  assert.deepEqual(pool.eligible,[good]);
  assert.match(pool.skipped[0].reason,/lacks native fields absent/);
});
