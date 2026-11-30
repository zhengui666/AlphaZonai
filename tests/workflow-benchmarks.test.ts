import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {Harness,createRegistry} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {improvementVerdict,researchExamples,splitBenchmarkWindow,type BenchmarkResult} from '../src/factor-benchmark.ts';
import {createCogAlpha,Resume,Runs,type Driver} from '../src/extension.ts';
import type {DiscoveredFactor} from '../src/factor-discovery.ts';
import {FactorRecord} from '../src/factor-library.ts';
import {installPublicFactors,publicFactorPins} from '../src/factor-parents.ts';
import {minute,type Candidate} from '../src/method.ts';

const parent={id:'change-parent',name:'Price change',formula:'price',hypothesis:'Price change predicts returns.',
  code:'def factor(df):\n    return df.price',evaluationMode:'time_series' as const,inputs:{fields:['price']}};
const controls=['control:price-level','control:one-step-return'];
const span={startNs:'1000000000000000001',endExclusiveNs:'1000000000000004001'};
const windows=splitBenchmarkWindow(span)!;

test('the holdout gate requires independent provenance and evidence for every reference',()=>{
  assert.equal(windows.confirmation.startNs,'1000000000000003001');
  const baseline:DiscoveredFactor={...parent,reason:'Matching hypothesis.',provenance:[{kind:'public',location:'library'}]};
  const row={id:'0.3',baselineId:parent.id} as Candidate;
  const result:BenchmarkResult={scope:{},standalone:controls.map(id=>({kind:'control',id})),
    comparisons:[parent.id,...controls].map(id=>({candidateId:row.id,referenceId:id,referenceKind:id===parent.id?'baseline':'control',status:'better'}))};
  const group={evaluationMode:'time_series' as const,discovery:result,confirmation:result};
  const verdict=()=>improvementVerdict(row,baseline,group,windows);
  assert.equal(verdict().status,'supported');
  baseline.provenance.push({kind:'run',location:'prior',endExclusiveNs:span.endExclusiveNs});
  assert.equal(verdict().status,'unconfirmed');
  baseline.provenance[1].endExclusiveNs='unreadable';
  assert.equal(verdict().status,'unconfirmed');
  baseline.provenance[1].endExclusiveNs=windows.discovery.endExclusiveNs;
  result.comparisons[1].status='recycled';
  assert.equal(verdict().status,'unsupported');
  result.comparisons.pop();
  result.comparisons[1].status='better';
  assert.equal(verdict().status,'unconfirmed');
});

test('the Lead sees compatible text-only inspiration and frozen definitions with independent source dates',()=>{
  const publicSource={kind:'public' as const,location:'https://example.com/factors'};
  const baseline:DiscoveredFactor={...parent,reason:'Matching hypothesis.',provenance:[publicSource]};
  const source={id:'note',name:'Paper reference',status:'inspiration' as const,reason:'No code',hypothesis:'Opening prices matter.',provenance:[publicSource]};
  const library={selected:[baseline],skipped:[source,{...source,id:'future-run',provenance:[{kind:'run' as const,location:'run',endExclusiveNs:span.endExclusiveNs}]},
    {...source,id:'missing-field',inputs:{fields:['volume']}}]};
  const descriptions=researchExamples(library,windows.confirmation,{featureColumns:['price']});
  assert.deepEqual(descriptions.map(d=>[d.id,d.use]),[[parent.id,'unchanged baseline'],['note','inspiration only']]);
  assert.equal(descriptions[1].citation,publicSource.location);
});

test('resuming a run uses frozen sources, withholds later observations until drafting ends and rejects a discovery-only gain',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-factor-holdout-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const manifest=join(dir,'library.json');
  await writeFile(manifest,JSON.stringify({version:'one',factors:[parent]}));
  const events:string[]=[];
  const driver:Driver={keys:['quality'],contract:'Return a Python factor.',
    prepare:async c=>{
      events.push('prepare '+(c.benchmarkPhase??'full'));
      // The catalog transforms the original native field "ts" into the frame column "native.ts".
      assert.equal(c.targetField,'ts');
      return {rows:100,labelRows:99,columns:['price','native.ts'],targetField:'native.ts',...(c.benchmarkWindow??span)};
    },
    score:async(code,c)=>{
      assert.equal(c.benchmarkPhase,'discovery');
      assert.deepEqual(c.discoveryWindow,windows.discovery);
      assert.equal(c.factorSources,undefined);
      return {scores:{quality:code.includes('derivative')?1:0.5}};
    },
    compare:async(factors,c)=>{
      events.push('measure '+c.benchmarkPhase);
      assert.equal(c.targetField,'native.ts');
      const refs=factors.filter(f=>f.kind==='baseline');
      assert.equal(refs.length,1);
      assert.equal(refs[0].code,parent.code);
      return {scope:{},standalone:controls.map(id=>({id,kind:'control'})),comparisons:factors.filter(f=>f.kind==='candidate').flatMap(f=>{
        if(f.parentId)assert.equal(f.parentId,refs[0].id);
        return [refs[0].id,...controls].map(referenceId=>({candidateId:f.id,referenceId,
          referenceKind:referenceId===refs[0].id?'baseline':'control',
          status:c.benchmarkPhase==='confirmation'&&referenceId===refs[0].id?'no_gain':'better'}));
      })};
    }};
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},driver,async(_api,_ctx,id,prompt)=>{
    events.push('ask '+id);
    if(id.startsWith('feedback:'))return '{"summary":"Observed discovery scores."}';
    if(id.includes(':guidance'))return '{"guidance":"Compare price changes."}';
    if(id.includes(':review:')||id.endsWith(':promotion'))return '{"logic":{"pass":true,"reason":"Aligned"},"codeQuality":{"pass":true,"reason":"Causal"}}';
    const derived=prompt.includes('nonempty JSON strings change');
    // A malformed first reply is retried against the same frozen parent.
    if(derived&&!id.includes(':format:'))return JSON.stringify(parent);
    return JSON.stringify({...parent,code:parent.code+(derived?' * 2 # derivative':''),...(derived&&{change:'Double price.',rationale:'Test its scale.'})});
  });
  const registry=createRegistry();registry.install(extension);
  const open=()=>openNodeSqliteStorage(join(dir,'pi.db')).then(store=>Harness.open(store,{registry,models:createModels()},ctx));
  let h=await open();
  try{
    const root=await h.root(ctx),id='bench';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,generations:[],status:'queued',pause:true};
      return tx.createTask(Run,{id,seed:42,targetField:'ts',decisionIntervalSeconds:60,evaluationMode:'time_series',factorSources:{local:[manifest]},
        rules:{...minute,generations:1,initial:1,children:1,repairs:1}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const run=async()=>(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    await t.waitFor(async()=>assert.equal((await run()).status,'paused'),{timeout:5000});
    await h.close(ctx);
    await rm(manifest);
    h=await open();
    const reopened=await h.root(ctx);
    await reopened.commit(async tx=>{
      (await tx.doc(Runs,reopened.id)).runs[id].pause=false;
      await tx.signal(task,Resume,'generation:0',{action:'resume'});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=await run();
    assert.equal(report.status,'completed');
    assert.equal(report.factorLibrary.selected.length,1);
    assert.deepEqual(events.filter(event=>event.startsWith('prepare')),['prepare full','prepare discovery','prepare confirmation']);
    assert.deepEqual(events.filter(event=>event.startsWith('measure')),['measure discovery','measure discovery','measure confirmation']);
    const [generation,last]=report.generations;
    assert.equal(generation.benchmarks[0].confirmation,undefined);
    const derived=last.rows.find(row=>row.baselineId);
    assert.deepEqual(derived.revisions[0].parentRevisionIds,[report.factorLibrary.selected[0].id]);
    assert.equal(derived.benchmark.status,'unsupported');
    assert.equal(derived.promotion,undefined);
    assert.ok(!last.elites.includes(derived.id));
    assert.ok(events.indexOf('ask '+derived.id+':mutation:format:1')<events.indexOf('measure confirmation'));
  }finally{await h.close(ctx);}
});

test('unusable discovery dates keep ordinary candidates on the full snapshot and prevent a holdout claim',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-factor-fallback-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const measured:string[]=[];
  const {Run,extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Python factor',prepare:async c=>{
      assert.notEqual(c.benchmarkPhase,'confirmation');
      return {...span,labelRows:c.benchmarkPhase==='discovery'?0:40,rows:50,columns:['price'],targetField:'price'};
    },
    score:async (code,c)=>{assert.equal(c.benchmarkPhase,undefined);measured.push(code);return {scores:{quality:1}};},
    compare:async(_factors,c)=>{assert.deepEqual(c.benchmarkWindow,span);return {scope:{},standalone:[],comparisons:[]};},
  },async(_api,_ctx,id)=>{
    if(id.includes(':guidance'))return '{"guidance":"Check changes."}';
    if(id.includes(':review:'))return '{"logic":{"pass":true,"reason":"Measured"},"codeQuality":{"pass":true,"reason":"Current observations"}}';
    if(id.startsWith('feedback:'))return '{"summary":"Full-window scores."}';
    return JSON.stringify({...parent,change:'Double the price.',rationale:'Test its scale.'});
  });
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx), id='partial-catalog';
    const task=await root.commit(async tx=>{
      const runs=(await tx.doc(Runs,root.id)).runs;
      runs.prior={id:'prior',input:{end:'1990-01-01'},generations:[{rows:[{id:'0.0',revisions:[parent]}]}]};
      runs[id]={id,generations:[],status:'queued'};
      return tx.createTask(Run,{id,seed:42,decisionIntervalSeconds:60,evaluationMode:'time_series',factorSources:{},
        rules:{...minute,generations:0,initial:1}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed');
    assert.deepEqual(report.benchmarkWindows.discovery,span);
    assert.match(report.benchmarkWindows.confirmationFailure,/NO_RESEARCH_LABELS/);
    const [generation]=report.generations;
    assert.equal(generation.benchmarks[0].confirmation,undefined);
    assert.equal(generation.rows[1].benchmark.status,'unconfirmed');
    assert.equal(generation.rows[0].scores.quality,1);
    assert.equal(measured.length,2);
  }finally{await h.close(ctx);}
});

test('an explicitly selected public translation stays a canonical parent through exploratory selection and frozen confirmation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-manual-benchmark-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const pin=publicFactorPins[0], id='manual-benchmark';
  const {Run,extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Python factor',prepare:async c=>({...c.benchmarkWindow??span,rows:50,labelRows:40,
      columns:['open','high','low','close'],targetField:'close'}),
    score:async(code)=>({scores:{quality:1+Number(code.split('#').at(-1))}}),
    compare:async(factors,c,_signal,mode)=>{
      assert.equal(mode,'time_series');
      const original=factors.find(f=>f.kind==='baseline')!;
      assert.equal(original.code,pin.code);
      return {scope:{},standalone:controls.map(id=>({id,kind:'control'})),comparisons:factors.filter(f=>f.kind==='candidate')
        .flatMap(f=>[original.id,...controls].map(referenceId=>({candidateId:f.id,referenceId,
          referenceKind:referenceId===original.id?'baseline':'control',status:'better'})))};
    },
  },async(_api,_ctx,key)=>{
    if(key.includes(':guidance'))return '{"guidance":"Check OHLC."}';
    if(key.includes(':review:')||key.includes(':promotion'))return '{"logic":{"pass":true,"reason":"Measured"},"codeQuality":{"pass":true,"reason":"Current observations"}}';
    if(key.startsWith('feedback:'))return '{"summary":"Discovery scores."}';
    return JSON.stringify({name:'Adaptation',code:'def factor(df): return df.close #'+key.split(':')[0],formula:'close',
      hypothesis:'The current close predicts returns.',inputs:{fields:['close']},evaluationMode:'time_series',
      change:'Use the current close.',rationale:'Test variation in levels.'});
  });
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models:createModels()},ctx);
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      await installPublicFactors(tx);
      (await tx.doc(Runs,root.id)).runs[id]={id,generations:[],status:'queued'};
      return tx.createTask(Run,{id,seed:42,horizon:5,decisionIntervalSeconds:60,evaluationMode:'time_series',factorSources:{},
        parentRevisionIds:[pin.id],rules:{...minute,generations:1,initial:2,children:3,parents:1}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed');
    const [baseline]=report.factorLibrary.selected, [first,last]=report.generations;
    assert.equal(baseline.libraryId,pin.id);
    assert.match(baseline.adaptation,/local translation/i);
    assert.deepEqual(report.parentSelection.eligible,[pin.id]);
    const earlier=first.rows[1];
    assert.deepEqual(earlier.parents,[pin.id]);
    assert.deepEqual(earlier.revisions[0].parentRevisionIds,[pin.id]);
    assert.equal(earlier.baselineId,baseline.id);
    assert.equal(earlier.benchmark.status,'unconfirmed');
    assert.deepEqual(first.parents,[earlier.id]);
    const recorded=await h.snapshot(FactorRecord,earlier.revisions[0].libraryId,ctx);
    assert.equal(recorded?.validation,'eligible');
    assert.equal(recorded?.qualification,'absolute_scores');
    assert.equal(recorded?.benchmark?.status,'unconfirmed');
    assert.deepEqual(last.rows[0].parents,[earlier.id]);
    assert.equal(last.rows[1].operation,'crossover');
    assert.equal(last.rows[1].parents.length,2);
    assert.ok(last.rows[1].revisions[0].parentLibraryIds.includes(pin.id));
    const terminal=last.rows.find(row=>row.baselineId===baseline.id);
    assert.deepEqual(terminal.parents,[pin.id]);
    assert.deepEqual(terminal.revisions[0].parentLibraryIds,[pin.id]);
    assert.equal(terminal.benchmark.status,'supported');
    assert.equal(terminal.promotion.status,'confirmed');
    assert.equal((await h.snapshot(FactorRecord,terminal.revisions[0].libraryId,ctx))?.benchmark?.status,'supported');
  }finally{await h.close(ctx);}
});
