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
      assert.match(pin.id,/^public:alpha\d+:(?:time_series|cross_sectional):[0-9a-f]{64}$/);
      assert.deepEqual(stored,{...pin,validation:'draft'});
      assert.equal(stored.source.version,'arXiv:1601.00991v1');
      assert.match(stored.code,/def factor\(df\)/);
      assert.equal(stored.evaluation,undefined);
    }
  }finally{await session.close(ctx);}
});

const catalog=(native=['close'])=>({native,index:['ts','instrument'],derived:[],aliases:Object.fromEntries(native.map(name=>[name,name]))});
const fieldCatalog={time_series:catalog(),cross_sectional:{...catalog(['close','native.quote_mid']),aliases:{'native.quote_mid':'quote_mid',close:'close'},derived:['quote_ts','quote_mid']}};
const check=async()=>({});

test('public formulas need explicit selection and an available implementation on the chosen clock',async()=>{
  const pins=publicFactorPins.map(pin=>({...pin,validation:'draft' as const}));
  const ids=pins.map(pin=>pin.id);
  const ohlc=['open','high','low','close'];
  const pool=await resolveLibraryParents(pins,ids,{fieldCatalog:{time_series:catalog(ohlc)}},check);
  assert.deepEqual(pool.eligible.map(pin=>pin.name),['Alpha #101']);
  assert.equal(pool.skipped.length,3);
  assert.match(pool.skipped[0].reason,/vwap/);
  const full=catalog([...ohlc,'vwap']);
  const all=await resolveLibraryParents(pins,ids,{fieldCatalog:{time_series:full,cross_sectional:full}},check);
  assert.deepEqual(all.eligible,pins);
  for(const pin of pins)assert.deepEqual(all.modesById[pin.id],[pin.evaluationMode]);
});

test('declared inputs use physical fields, excluding index and derived names',async()=>{
  for(const columns of [['close'],['close','open']]){
    const pool=await resolveLibraryParents([local],[local.id],{fieldCatalog:{time_series:catalog(columns)}},check);
    assert.deepEqual(pool.eligible,[local]);
  }
  const good:FactorEntry={...local,evaluationMode:'cross_sectional',inputs:{fields:['close','quote_mid']}};
  const bad:FactorEntry={...good,id:'local:absent-field:0.1@1',inputs:{fields:['ts','event_signal','native.quote_mid']}};
  const pool=await resolveLibraryParents([good,bad],[good.id,bad.id],{fieldCatalog},check);
  assert.deepEqual(pool.eligible,[good]);
  assert.match(pool.skipped[0].reason,/ts, event_signal, native.quote_mid/);
});

test('manual reuse distinguishes timing, eligibility, input failures and offline evaluators',async()=>{
  const cases:[Partial<FactorEntry>,RegExp][]=[
    [{validation:'draft'},/draft/],
    [{validation:'evaluated'},/evaluated/],
    [{inputs:{fields:['bid','ask']}},/bid, ask/],
    [{evaluationMode:'cross_sectional'},/requires cross_sectional/],
    [{sourceEndNs:'201'},/overlaps/],
    [{sourceEndNs:undefined},/no known end/],
    [{inputs:{minHistory:61}},/INSUFFICIENT_INPUT_COVERAGE/],
  ];
  const entries=cases.map(([patch],index)=>({...local,sourceEndNs:'200',...patch,id:'case-'+index}));
  const pool=await resolveLibraryParents(entries,entries.map(x=>x.id),{
    fieldCatalog,evaluationMode:'time_series',confirmationStartNs:'200',
  },async()=>({failure:'INSUFFICIENT_INPUT_COVERAGE'}));
  assert.deepEqual(pool.eligible,[]);
  pool.skipped.forEach((item,index)=>assert.match(item.reason,cases[index][1]));
  const offline=await resolveLibraryParents([local],[local.id],{fieldCatalog});
  assert.match(offline.skipped[0].reason,/Evaluator unavailable/);
  const controller=new AbortController();
  await assert.rejects(resolveLibraryParents([local],[local.id],{fieldCatalog},async()=>{
    controller.abort();
    throw Error('check interrupted');
  },controller.signal),{name:'AbortError'});
});
