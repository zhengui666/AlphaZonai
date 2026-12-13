import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import cluster from 'node:cluster';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {ctx,withAbortSignal} from '../src/store.ts';
import {Store} from '../src/store.ts';
import {createCogAlpha,nautilusDriver} from '../src/extension.ts';
import {RunRecord,createRun} from '../src/run-state.ts';
import {config as fixtureConfig,startRun} from './workflow-fixture.ts';
import {factorExport} from '../src/evolution.ts';
import {saveLibraryRevision,setLibraryEvaluation,FactorRecord} from '../src/factor-library.ts';
import {minute} from '../src/method.ts';
import {settingsStore} from '../src/settings.ts';

// Opening displacement and current volume independently contribute to the next
// close. Neither observable contains the other, or the independent future noise.
const catalogFixture = `
import sys
from pathlib import Path
import numpy as np
import pandas as pd
from nautilus_trader.model.data import Bar, BarType
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog
sys.path.insert(0, 'quant')
from bridge import sandbox_available
if not sandbox_available():
    sys.exit(77)
catalog = ParquetDataCatalog.from_uri(Path(sys.argv[1]).as_uri())
series = BarType.from_str("BTC.SIM-1-MINUTE-LAST-EXTERNAL")
start = pd.Timestamp("2026-01-01T00:00Z").value
random = np.random.default_rng(26)
bars = []
close = 100.
def price(n):
    return Price.from_str(f'{n:.6f}')
for minute in range(512):
    x, y, noise = random.uniform(-1, 1, 3)
    opening = close * (1 + x / 100)
    high, low = max(opening, close) + .02, min(opening, close) - .02
    stamp = start + minute * 60_000_000_000
    bars.append(Bar(series, price(opening), price(high), price(low), price(close),
                    Quantity.from_int(round(100 + y * 90)), stamp, stamp))
    close *= 1 + (x + y + (1 + (minute % 37) / 37) * noise / 2) / 1000
catalog.write_data(bars)
`;

const baseline={
  id:'opening-displacement',name:'Opening displacement',hypothesis:'Opening displacement predicts returns.',
  formula:'100 * (open / close - 1)',code:'def factor(df):\n    return (df.open / df.close - 1) * 100',
  inputs:{fields:['open','close']},evaluationMode:'time_series',
};
const derivative={
  name:'Volume-adjusted displacement',hypothesis:'Current volume adds independent information.',
  formula:'(100 * (open / close - 1) + (volume - 100) / 90) when volume > 28',
  code:'def factor(df):\n    return ((df.open / df.close - 1) * 100 + (df.volume - 100) / 90).where(df.volume > 28)',
  inputs:{fields:['open','close','volume']},evaluationMode:'time_series',
  change:'Add centered current volume and exclude low-volume bars.',rationale:'Opening displacement omits concurrent trading activity.',
};
const ordinary={name:'Closing price',hypothesis:'Price level predicts returns.',formula:'close',
  code:'def factor(df):\n    return df.close',inputs:{fields:['close']},evaluationMode:'time_series'};
const publicParent={id:'public-volume',name:'Published volume level',hypothesis:'Current volume predicts returns.',
  formula:'volume - 100',code:'def factor(df):\n    return df.volume - 100',inputs:{fields:['volume']},
  evaluationMode:'time_series',source:'https://factors.example.org/volume-study'};
const recycled={...publicParent,name:'Volume level on liquid bars',formula:'(volume - 100) when volume > 28',
  code:'def factor(df):\n    return (df.volume - 100).where(df.volume > 28)',
  change:'Exclude low-volume bars.',rationale:'Test whether omitting low volume adds information.'};

test('research snapshots, isolated comparisons and exported lineage agree on native catalog bars',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-benchmark-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const catalog=join(dir,'catalog');
  const fixture=spawnSync('python3',['-c',catalogFixture,catalog],{encoding:'utf8'});
  if(fixture.status===77){t.skip('Local Bubblewrap factor worker is unavailable');return;}
  assert.equal(fixture.status,0,fixture.stderr);
  const manifest=join(dir,'factors.json');
  const get=globalThis.fetch;
  const publicUrl='https://factors.example.org/manifest.json';
  const missingUrl='https://factors.example.org/missing.json';
  await writeFile(manifest,JSON.stringify({version:'local-v1',factors:[baseline]}));
  t.mock.method(globalThis,'fetch',async (url:string|URL)=>{
    if(String(url)===missingUrl)return new Response(null,{status:404});
    assert.equal(String(url),publicUrl);
    return Response.json({version:'public-v3',factors:[{...baseline,id:'published-opening'},publicParent,
      {id:'paper-only',name:'Opening effect paper',source:'https://factors.example.org/paper'}]});
  });

  const stateDir=join(dir,'state');
  await settingsStore(stateDir).edit(s=>{s.data.port=0;s.data.catalog=pathToFileURL(catalog).href;s.review.enabled=false;});
  await writeFile(join(stateDir,'protocol.json'),JSON.stringify({version:3,engine:'codex',database:'alpha.sqlite'}));
  const workers={stateDir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const reviewed:string[]=[];
  const plans:string[]=[];
  const {Run,jobs}=createCogAlpha(workers,nautilusDriver(workers),async (_api,_ctx,id,prompt)=>{
    if(id.startsWith('lead:')){
      plans.push(prompt);
      const {branches}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"branches":'))!);
      return JSON.stringify({briefs:branches.map(({branchId})=>({branchId,hypothesis:'Test the current bar data.'})),sourceIds:[]});
    }
    if(id.includes(':review:')||id.includes(':eligibility_review:')||id.endsWith(':promotion')){
      if(id.endsWith(':promotion'))reviewed.push(prompt);
      return JSON.stringify({codeQuality:{pass:true,reason:'Aligned to source rows.'},logic:{pass:true,reason:'Only current bar data.'}});
    }
    const parent=id.startsWith('0.2:')?derivative:id.startsWith('0.3:')?recycled:ordinary;
    const {name,formula,hypothesis,inputs,code,change,rationale}=parent;
    if(id.includes(':research'))return JSON.stringify({name,expectedDirection:'exploratory',formula:id.startsWith('0.1:')?formula+' after 9999 observations':formula,hypothesis,fields:inputs.fields,change,rationale:rationale??hypothesis});
    return JSON.stringify({code,inputs:id.startsWith('0.1:')?{...inputs,minHistory:9999}:inputs});
  });

  const id='eeabca26-26ab-4a92-9a11-dcd000000026';
  const prior='46d96efb-92af-4ea1-97ce-24fb58000026';
  const priorLibraryId='local:'+prior+':0.1@1';
  const harness=new Store(join(stateDir,'alpha.sqlite'),jobs);
  let run;
  try{
    const root=harness;
    const config=fixtureConfig(id,{catalog:pathToFileURL(catalog).href,data:{data_cls:'Bar'},direction:'Opening displacement and volume',
      start:'2026-01-01T00:00:00Z',end:'2026-01-01T08:32:00Z',horizon:1,
      seed:26,localFactorSearch:true,webResearch:true,factorSources:{local:[manifest],public:[publicUrl,missingUrl]},
      rules:{...minute,initial:2,parents:2,generations:1,parallel:2,maxCandidates:4,maxModelCalls:50}});
    const task=await root.commit(async tx=>{
      const task=await startRun(tx,Run,config);
      const {preset,profiles,connection,model,effort,serviceTier,catalog,factorSources,id,...input}=config;
      await createRun(tx,{id:prior,task,status:'completed',preset,profiles,connection,model,effort,serviceTier,
        input:{...input,start:'2025-01-01',end:'2025-01-02'},admission:{},current:1,created:'2025-01-03',generations:[],
        limit:1,modelSubmissions:0,candidateSubmissions:0});
      for(const [i,factor] of [baseline,publicParent].entries()){
        const candidateId='0.'+(i+1),revisionId=candidateId+'@1',id='local:'+prior+':'+revisionId;
        await saveLibraryRevision(tx,{id,origin:'local',runId:prior,stage:'generation',revisionId,candidateId,operator:'factor-seed',
          sourceEndNs:String(BigInt(Date.parse('2025-01-02'))*1_000_000n),parentRevisionIds:[],evaluationMode:'time_series',
          name:factor.name,hypothesis:factor.hypothesis,formula:factor.formula,inputs:factor.inputs,code:factor.code});
        await setLibraryEvaluation(tx,id,'eligible',{runId:prior,scope:{horizon:1},direction:1,scores:{ic:.2,rank_ic:.2}});
      }
      return task;
    },ctx);
    const original=await harness.snapshot(FactorRecord,priorLibraryId,ctx);
    assert.equal(original?.validation,'eligible');
    harness.resume();
    const settled=await harness.waitForJob(task,withAbortSignal(AbortSignal.timeout(120_000),ctx));
    run=await harness.snapshot(RunRecord,id,ctx);
    const fault=settled.state.status==='terminal'&&settled.state.outcome.status==='faulted'&&settled.state.outcome.error.message;
    assert.equal(run.status,'completed',run.error||fault||undefined);
    const selected=run.factorLibrary.selected.find(f=>f.code===baseline.code);
    const imported=run.factorLibrary.selected.find(f=>f.code===publicParent.code);
    assert.ok(selected&&imported, JSON.stringify(run.factorLibrary));
    assert.equal(selected.code,baseline.code);
    assert.deepEqual(new Set(selected.provenance.map(source=>source.kind)),new Set(['run','local','public']));
    assert.ok(run.factorLibrary.skipped.some(item=>item.status==='inspiration'));
    assert.ok(run.factorLibrary.skipped.some(item=>item.status==='unavailable'));
    const selectedRecord=await harness.snapshot(FactorRecord,selected.libraryId,ctx);
    assert.equal(selectedRecord?.code,baseline.code);
    assert.equal(selectedRecord?.formula,baseline.formula);
    assert.deepEqual(await harness.snapshot(FactorRecord,priorLibraryId,ctx),original);
    const publicRecord=await harness.snapshot(FactorRecord,imported.libraryId,ctx);
    assert.equal(publicRecord?.code,publicParent.code);
    assert.ok(imported.provenance.some(source=>source.location===publicUrl&&source.revision==='public-v3'));
    assert.ok(imported.provenance.some(source=>source.reference===publicParent.source));
    assert.ok(plans.some(prompt=>prompt.includes(baseline.formula)&&prompt.includes('inspiration only')));
    assert.equal(run.benchmarkWindows.discovery.endExclusiveNs,run.benchmarkWindows.confirmation.startNs);
    assert.equal(run.coverage.endExclusiveNs,String(BigInt(Date.parse(config.end))*1_000_000n));
    const [generation]=run.generations;
    const adapted=generation.rows.find(row=>row.baselineId===selected.id);
    assert.ok(adapted,JSON.stringify(generation.rows));
    const revision=adapted.revisions.at(-1);
    assert.deepEqual(revision.parentLibraryIds,[selected.libraryId]);
    const adaptedRecord=await harness.snapshot(FactorRecord,revision.libraryId,ctx);
    assert.equal(adaptedRecord?.validation,'eligible',JSON.stringify({row:adapted,reason:generation.reasons[adapted.id]}));
    assert.deepEqual(adaptedRecord?.parentRevisionIds,revision.parentLibraryIds);
    assert.equal(adaptedRecord?.change,derivative.change);
    assert.equal(adaptedRecord?.rationale,derivative.rationale);
    assert.equal(adaptedRecord?.benchmark?.status,'supported');
    assert.equal(adaptedRecord?.benchmark?.baselineId,selected.id);
    const evidence=adaptedRecord?.benchmark?.evidence;
    assert.ok(evidence&&typeof evidence==='object'&&!Array.isArray(evidence));
    assert.equal(adapted.revisions.at(-1).code,derivative.code);
    assert.equal(adapted.revisions.at(-1).change,derivative.change);
    assert.equal(adapted.revisions.at(-1).rationale,derivative.rationale);
    assert.equal(adapted.benchmark.status,'supported',adapted.benchmark.detail);
    assert.equal(adapted.promotion?.status,'confirmed');
    assert.ok(generation.elites.includes(adapted.id));
    const copy=generation.rows.find(row=>row.baselineId===imported.id);
    assert.equal(copy.benchmark.status,'unsupported',JSON.stringify([copy.benchmark,copy.discoveryBenchmark]));
    assert.ok(!generation.elites.includes(copy.id));
    assert.deepEqual(copy.revisions[0].parentLibraryIds,[imported.libraryId]);
    const copyRecord=await harness.snapshot(FactorRecord,copy.revisions[0].libraryId,ctx);
    assert.notEqual(copyRecord?.validation,'eligible');
    assert.equal(copyRecord?.benchmark?.status,copy.benchmark.status);
    const failed=generation.rows.find(row=>row.id==='0.1');
    assert.equal(failed.failure,'INSUFFICIENT_INPUT_COVERAGE',JSON.stringify(failed));
    const failedEntry=await harness.snapshot(FactorRecord,failed.revisions.at(-1).libraryId,ctx);
    assert.equal(failedEntry?.validation,'failed');
    assert.equal(failedEntry?.evaluation?.failure,failed.failure);
    assert.ok(reviewed.some(prompt=>prompt.includes(selected.id)&&prompt.includes('"delta"')&&prompt.includes('"confirmation"')));
    const [evaluation]=generation.benchmarks;
    for(const phase of ['discovery','confirmation']){
      const result=evaluation[phase];
      assert.deepEqual(result.scope.benchmarkWindow,run.benchmarkWindows[phase]);
      assert.equal(result.scope.evaluationMode,'time_series');
      assert.equal(result.scope.targetField,'close');
      assert.equal(result.scope.horizon,1);
      const observations=phase==='discovery'?384:128;
      assert.equal(result.scope.observations,observations);
      assert.equal(result.scope.labeledRows,observations-1,'Each window must mature its own forward returns.');
      const parent=result.standalone.find(entry=>entry.id===selected.id);
      const child=result.standalone.find(entry=>entry.id===adapted.id);
      assert.ok(parent.coverage.scoredRows>child.coverage.scoredRows);
      const comparisons=result.comparisons.filter(pair=>pair.candidateId===adapted.id);
      assert.deepEqual(new Set(comparisons.filter(pair=>!pair.diagnostic).map(pair=>pair.referenceId)),
        new Set([selected.id,'control:price-level','control:one-step-return']));
      assert.deepEqual(comparisons.filter(pair=>pair.diagnostic).map(pair=>pair.referenceId),['control:bar-return']);
      assert.ok(!evaluation.required[adapted.id].includes('control:bar-return'));
      const incremental=comparisons.filter(pair=>pair.referenceId===selected.id||pair.referenceKind==='control');
      assert.deepEqual(evidence[phase],incremental);
      const parentPair=comparisons.find(pair=>pair.referenceId===selected.id);
      assert.ok(parentPair.delta.rank_ic>.15);
      assert.equal(parentPair.status,'better');
      assert.ok(parentPair.coverage.scoredRows>0&&parentPair.coverage.scoredRows<=child.coverage.scoredRows);
      assert.ok(!('coverage' in parentPair.candidate)&&!('coverage' in parentPair.reference));
    }
    const exported=factorExport(run);
    assert.ok(exported.factors.some(factor=>factor.id===adapted.id&&factor.parentRevisionIds.includes(selected.id)));
    assert.deepEqual(exported.factorLibrary,run.factorLibrary);
    assert.deepEqual(exported.benchmarks[0].evaluations,generation.benchmarks);
  }finally{
    await harness.close(ctx);
  }

  cluster.setupPrimary({exec:fileURLToPath(new URL('../src/server.ts',import.meta.url)),cwd:dir,execArgv:[]});
  const server=cluster.fork(),exited=once(server,'exit');
  try{
    const [address]=await once(server,'listening',{signal:AbortSignal.timeout(20_000)});
    const api='http://127.0.0.1:'+address.port+'/api';
    const response=await get(api+'/runs/'+id+'/export');
    assert.equal(response.status,200);
    const exported=await response.json();
    assert.equal(exported.schemaVersion,6);
    const status=await (await get(api+'/runs/'+id+'?view=status')).json();
    assert.equal(status.status,'completed');
    assert.equal(status.generations,undefined);
    const stream=await get(api+'/runs/'+id+'/events');
    const reader=stream.body.getReader();
    const initial=JSON.parse(new TextDecoder().decode((await reader.read()).value).split('data: ')[1]);
    assert.deepEqual(initial,{...status,version:1});
    await reader.cancel();
    const inputs={start:'2026-01-01T00:00:00Z',end:'2026-01-01T08:32:00Z',horizon:1,data:{data_cls:'Bar'}};
    const post=(raw:object)=>get(api+'/evaluations',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(raw)});
    const measure=async(raw:object)=>{
      const r=await post(raw);
      assert.equal(r.status,202,JSON.stringify(await r.json()));
      let record;
      await t.waitFor(async()=>{
        record=await (await get(api+'/evaluations/'+raw.id)).json();
        assert.ok(['completed','failed'].includes(record.status));
      },{timeout:60_000,interval:200});
      assert.equal(record.status,'completed',record.error);
      assert.equal(record.snapshot.rows,512);
      return record;
    };
    const revisionId=exported.factors[0].libraryId;
    const failedRevision=run.generations[0].rows.find(r=>r.failure)?.revisions.at(-1)?.libraryId;
    assert.ok(failedRevision);
    const retest={...inputs,referenceIds:[failedRevision],id:'0a28b75b-0fc7-43d9-81a1-96c9df11f643',kind:'factor',revisionId};
    const measured=await measure(retest);
    assert.ok(measured.result.comparison.comparisons.some(pair=>pair.referenceId===failedRevision&&pair.status==='unavailable'));
    assert.equal(measured.result.direction,exported.factors[0].direction);
    assert.equal(measured.result.overlap,'overlap');
    assert.ok(measured.result.scores.rank_ic>0);
    assert.equal((await post(retest)).status,202);
    assert.equal((await post({...retest,horizon:2})).status,409);
    const definition=await (await get(api+'/factor-library/'+encodeURIComponent(revisionId))).json();
    assert.deepEqual(definition.measurements.map(m=>m.id),[retest.id]);
    const event=await measure({...inputs,id:'1b28b75b-0fc7-43d9-81a1-96c9df11f643',kind:'event',dropThreshold:.0005});
    assert.ok(event.result.hits>0);
    assert.equal(event.result.matured+event.result.missing,event.result.hits);
    assert.equal(event.result.condition.targetField,'close');
    assert.equal((await (await get(api+'/evaluations')).json()).length,2);
    assert.deepEqual(exported.factorLibrary,run.factorLibrary);
    assert.deepEqual(exported.sourceCatalogQueries[prior],{data_cls:'Bar'});
    const {rows,benchmarks}=run.generations[0];
    assert.deepEqual(exported.lineage.map(r=>r.libraryId).sort(),
      rows.flatMap(row=>row.revisions.map(r=>r.libraryId)).sort());
    assert.deepEqual(exported.benchmarks[0].evaluations,benchmarks);
    for(const parent of run.factorLibrary.selected){
      const stored=exported.libraryAncestors.find(r=>r.id===parent.libraryId);
      assert.ok(stored);
      assert.equal(stored.code,parent.code);
      const child=rows.find(row=>row.baselineId===parent.id).revisions[0];
      assert.deepEqual(exported.lineage.find(r=>r.libraryId===child.libraryId).parentLibraryIds,[stored.id]);
    }
  }finally{
    server.process.kill('SIGTERM');
    await exited;
  }
});
