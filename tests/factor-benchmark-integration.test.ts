import assert from 'node:assert/strict';
import {execFile,spawn,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import cluster from 'node:cluster';
import {once} from 'node:events';
import {access,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {createRegistry,Harness} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createCogAlpha,nautilusDriver,Runs} from '../src/extension.ts';
import {factorExport} from '../src/evolution.ts';
import {backfillFactorLibrary,FactorRecord,saveLibraryRevision} from '../src/factor-library.ts';
import {minute,roles} from '../src/method.ts';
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
  await settingsStore(stateDir).edit(s=>{s.data.port=0;s.review.enabled=false;});
  const workers={stateDir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const reviewed:string[]=[];
  const plans:string[]=[];
  const {Run,extension}=createCogAlpha(workers,nautilusDriver(workers),async (_api,_ctx,id,prompt)=>{
    if(id.startsWith('lead:')){
      plans.push(prompt);
      return JSON.stringify({briefs:Object.fromEntries(roles.map(role=>[role.name,'Test the current bar data.']))});
    }
    if(id.includes(':review:')||id.includes(':eligibility_review:')||id.endsWith(':promotion')){
      if(id.endsWith(':promotion'))reviewed.push(prompt);
      return JSON.stringify({codeQuality:{pass:true,reason:'Aligned to source rows.'},logic:{pass:true,reason:'Only current bar data.'}});
    }
    if(id.startsWith('feedback:'))return '{"summary":"Measured candidate outcomes."}';
    if(id.includes('guidance'))return '{"guidance":"Test the observed bar features."}';
    if(id.includes(':mutation'))return JSON.stringify(prompt.includes(publicParent.name)?recycled:derivative);
    if(id.startsWith('0.1:'))return JSON.stringify({...ordinary,name:'Absent field',inputs:{fields:['auction_price']}});
    return JSON.stringify(ordinary);
  });
  const registry=createRegistry();
  registry.install(extension);
  const id='eeabca26-26ab-4a92-9a11-dcd000000026';
  const prior='46d96efb-92af-4ea1-97ce-24fb58000026';
  const priorLibraryId='local:'+prior+':0.1@1';
  const harness=await Harness.open(await openNodeSqliteStorage(join(stateDir,'pi.sqlite')),{registry,models:createModels()},ctx);
  let run;
  try{
    const root=await harness.root(ctx);
    const config={catalog:pathToFileURL(catalog).href,data:{data_cls:'Bar'},direction:'Opening displacement and volume',
      start:'2026-01-01T00:00:00Z',end:'2026-01-01T08:32:00Z',horizon:1,decisionIntervalSeconds:60,
      evaluationMode:'time_series',seed:26,leadPlanning:true,factorSources:{local:[manifest],public:[publicUrl,missingUrl]}};
    const task=await root.commit(async tx=>{
      const {runs}=await tx.doc(Runs,root.id);
      runs[prior]={id:prior,status:'completed',input:{start:'2025-01-01',end:'2025-01-02',data:{data_cls:'Bar'}},
        generations:[{keys:['ic'],elites:['0.1'],parents:['0.1'],rows:[{id:'0.1',role:'VolumeStructure',operation:'seed',
          parents:[],reviews:[],scores:{ic:.2},revisions:[{...baseline,stage:'generation',revisionId:'0.1@1'}]}]}]};
      await backfillFactorLibrary(tx,{[prior]:runs[prior]});
      runs[id]={id,input:config,generations:[],status:'queued'};
      return tx.createTask(Run,{id,...config,rules:{...minute,initial:2,parents:1,generations:0,parallel:2}},
        {ownership:{kind:'conversation'}});
    },ctx);
    const original=await harness.snapshot(FactorRecord,priorLibraryId,ctx);
    assert.equal(original?.validation,'eligible');
    harness.resume();
    const settled=await harness.waitForTask(task,withAbortSignal(AbortSignal.timeout(120_000),ctx));
    run=(await harness.snapshot(Runs,root.id,ctx))!.runs[id];
    const fault=settled.state.status==='terminal'&&settled.state.outcome.status==='faulted'&&settled.state.outcome.error.message;
    assert.equal(run.status,'completed',run.error||fault||undefined);
    assert.equal(run.shadow,undefined);
    const selected=run.factorLibrary.selected.find(f=>f.code===baseline.code);
    const imported=run.factorLibrary.selected.find(f=>f.code===publicParent.code);
    assert.ok(selected&&imported);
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
    assert.equal(publicRecord?.source?.version,'public-v3');
    assert.equal(publicRecord?.sourceProvenance?.location,publicUrl);
    assert.equal(publicRecord?.sourceProvenance?.reference,publicParent.source);
    assert.ok(imported.provenance.some(source=>source.reference===publicParent.source));
    assert.ok(plans.some(prompt=>prompt.includes(baseline.formula)&&prompt.includes('inspiration only')));
    assert.equal(run.benchmarkWindows.discovery.endExclusiveNs,run.benchmarkWindows.confirmation.startNs);
    assert.equal(run.coverage.endExclusiveNs,String(BigInt(Date.parse(config.end))*1_000_000n));
    const [generation]=run.generations;
    const adapted=generation.rows.find(row=>row.baselineId===selected.id);
    assert.ok(adapted);
    const revision=adapted.revisions.at(-1);
    assert.deepEqual(revision.parentLibraryIds,[selected.libraryId]);
    const adaptedRecord=await harness.snapshot(FactorRecord,revision.libraryId,ctx);
    assert.equal(adaptedRecord?.validation,'eligible');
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
    assert.equal(copy.benchmark.status,'unsupported');
    assert.ok(!generation.elites.includes(copy.id));
    assert.deepEqual(copy.revisions[0].parentLibraryIds,[imported.libraryId]);
    const copyRecord=await harness.snapshot(FactorRecord,copy.revisions[0].libraryId,ctx);
    assert.notEqual(copyRecord?.validation,'eligible');
    assert.equal(copyRecord?.benchmark?.status,copy.benchmark.status);
    const failed=generation.rows.find(row=>row.id==='0.1');
    assert.equal(failed.failure,'INSUFFICIENT_INPUT_COVERAGE');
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
      assert.deepEqual(new Set(comparisons.map(pair=>pair.referenceId)),
        new Set([selected.id,'control:price-level','control:one-step-return']));
      const incremental=comparisons.filter(pair=>pair.referenceId===selected.id||pair.referenceKind==='control');
      assert.deepEqual(evidence[phase],incremental);
      const parentPair=comparisons.find(pair=>pair.referenceId===selected.id);
      assert.ok(parentPair.delta.rank_ic>.15);
      assert.equal(parentPair.status,'better');
      assert.equal(parentPair.candidate.coverage.scoredRows,parentPair.reference.coverage.scoredRows);
      assert.ok(parentPair.candidate.coverage.scoredRows<=child.coverage.scoredRows);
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
    const response=await get('http://127.0.0.1:'+address.port+'/api/runs/'+id+'/export');
    assert.equal(response.status,200);
    const exported=await response.json();
    assert.equal(exported.schemaVersion,3);
    assert.equal(exported.shadow,undefined);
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

function researchTransport(){
  const provider=import.meta.resolve('@earendil-works/pi-ai/providers/openai');
  const events=import.meta.resolve('@earendil-works/pi-ai');
  const inline=(source:string)=>'data:text/javascript;base64,'+Buffer.from(source).toString('base64');
  const model=inline(`
import {openaiProvider as baseProvider} from ${JSON.stringify(provider)};
import {createAssistantMessageEventStream} from ${JSON.stringify(events)};
const factor = ${JSON.stringify(derivative)};
function reply(prompt){
  const planning=prompt.split(String.fromCharCode(10)).find(line=>line.startsWith('{"lenses":'));
  if(planning)return {briefs:Object.fromEntries(JSON.parse(planning).lenses.map(lens=>[lens.name,'Use observable bar inputs.']))};
  if(prompt.includes('Assess both criteria independently'))return {
    codeQuality:{pass:true,reason:'Implementation uses declared bar observations.'},
    logic:{pass:true,reason:'The formula tests contemporaneous volume and opening displacement.'}
  };
  if(prompt.includes('Write a note for the next generation'))return {summary:'Measured the opening displacement and volume hypothesis.'};
  if(prompt.includes('Return only the design brief')){
    if(!prompt.includes('Branch 1.0 ·'))return {status:'unsupported',reason:'No additional hypothesis for this lens.'};
    return {...factor,evaluationPlan:{mode:'time_series',clock:'observations',method:'predictive_association',fields:factor.inputs.fields}};
  }
  if(prompt.includes('Implementation brief:'))return {code:factor.code,inputs:factor.inputs,evaluationMode:factor.evaluationMode};
  throw Error('Unexpected scripted model prompt: '+prompt.slice(-300));
}
export function openaiProvider(){
  const base=baseProvider();
  function stream(model,transcript){
    const message=transcript.messages.findLast(msg=>msg.role==='user');
    const prompt=typeof message.content==='string'?message.content:message.content.map(part=>part.text).join('');
    const output=createAssistantMessageEventStream();
    const value={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),
      usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
    try{
      output.push({type:'done',reason:'stop',message:{...value,stopReason:'stop',content:[{type:'text',text:JSON.stringify(reply(prompt))}]}});
    }catch(error){
      output.push({type:'error',reason:'error',error:{...value,stopReason:'error',content:[],errorMessage:String(error)}});
    }
    return output;
  }
  return {...base,stream,streamSimple:stream};
}
`);
  return inline(`
import {registerHooks} from 'node:module';
registerHooks({resolve(specifier,context,next){
  if(specifier==='@earendil-works/pi-ai/providers/openai'&&context.parentURL===${JSON.stringify(new URL('../src/model-settings.ts',import.meta.url).href)})
    return {url:${JSON.stringify(model)},shortCircuit:true};
  return next(specifier,context);
}});
`);
}

const prospectiveFeed = `
import sys
import time
from pathlib import Path
from nautilus_trader.model.data import Bar, BarType, QuoteTick
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog

catalog_path = Path(sys.argv[1])
staging = catalog_path.with_name("feed")
catalog = ParquetDataCatalog.from_uri(staging.as_uri())
instrument = InstrumentId.from_str("BTC.SIM")
series = BarType.from_str("BTC.SIM-1-MINUTE-LAST-EXTERNAL")
next_bar = 0
for i in range(80):
    stamp = time.time_ns()
    if stamp >= next_bar:
        catalog.write_data([Bar(series, Price.from_str("99.000000"), Price.from_str("100.020000"),
            Price.from_str("98.980000"), Price.from_str("100.000000"), Quantity.from_int(400), stamp, stamp)])
        next_bar = stamp + 60_000_000_000
    size = Quantity.from_int(3)
    bid, ask = (Price.from_str(f"{p + i / 100:.6f}") for p in (99.98, 100.02))
    catalog.write_data([QuoteTick(instrument, bid, ask, size, size, stamp, stamp)])
    for fragment in staging.rglob("*.parquet"):
        destination = catalog_path / fragment.relative_to(staging)
        destination.parent.mkdir(parents=True, exist_ok=True)
        fragment.replace(destination)
    time.sleep(2)
`;

test('public CLI enrolls one prospective cohort and exports actual native quote measurements',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-shadow-public-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const catalog=join(dir,'catalog'),stateDir=join(dir,'state');
  const observations=spawnSync('python3',['-c',catalogFixture,catalog],{encoding:'utf8'});
  if(observations.status===77){t.skip('Local Bubblewrap factor worker is unavailable');return;}
  assert.equal(observations.status,0,observations.stderr);
  const runId=randomUUID(),incumbentRun=randomUUID(),incumbentId='local:'+incumbentRun+':0.0@1';
  const python=join(dir,'test-python');
  await writeFile(python,`#!/usr/bin/env python3
import os
import sys
from pathlib import Path
if Path(sys.argv[1]).name == "strategy_receiver.py":
    Path(__file__).with_name("receiver-called").touch()
    sys.exit(1)
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
`,{mode:0o700});
  await settingsStore(stateDir).edit(s=>{
    s.data.port=0;s.data.catalog=pathToFileURL(catalog).href;s.review.enabled=false;
    s.model.openai={type:'api_key',key:'offline-scripted-transport'};
    s.model.defaults={provider:'openai',model:'gpt-5.4',thinking:'medium',speed:null};
    s.nautilus.python=python;
    s.nautilus.targets=[{id:'test-receiver',label:'Test receiver',kind:'local',roles:['backtest','deploy'],profile:join(dir,'receiver.json')}];
  });
  const workers={stateDir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const registry=createRegistry();
  registry.install(createCogAlpha(workers).extension);
  const harness=await Harness.open(await openNodeSqliteStorage(join(stateDir,'pi.sqlite')),{registry,models:createModels()},ctx);
  try{
    const root=await harness.root(ctx);
    await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[incumbentRun]={id:incumbentRun,status:'completed',generations:[],
        input:{start:'2025-01-01',end:'2025-01-02',data:{data_cls:'Bar'}}};
      await saveLibraryRevision(tx,{...baseline,id:incumbentId,origin:'local',runId:incumbentRun,candidateId:'0.0',
        revisionId:'0.0@1',stage:'generation',operator:'factor-seed',parentRevisionIds:[]},'evaluated');
    },ctx);
  }finally{await harness.close(ctx);}

  const signal=AbortSignal.timeout(285_000);
  cluster.setupPrimary({exec:fileURLToPath(new URL('../src/server.ts',import.meta.url)),cwd:dir,
    execArgv:['--import='+researchTransport()]});
  const server=cluster.fork(),exited=once(server,'exit');
  try{
    const [address]=await once(server,'listening',{signal});
    const url='http://127.0.0.1:'+address.port;
    const invoke=(action:string,...args:string[])=>promisify(execFile)(process.execPath,[
      fileURLToPath(new URL('../cli/alphazonai.mjs',import.meta.url)),'runs',action,'--url',url,'--id',runId,...args],{signal});
    const read=async(action:string,...args:string[])=>JSON.parse((await invoke(action,...args)).stdout).data;
    const research=['--start','2026-01-01T00:00:00Z','--end','2026-01-01T08:32:00Z',
      '--horizon','1','--generations','1','--evaluation-mode','time_series','--decision-interval-seconds','30',
      '--max-quote-age-seconds','30','--seed','26','--shadow-incumbent',incumbentId];
    assert.deepEqual(await read('start',...research,'--shadow-minutes','2'),{id:runId});
    assert.deepEqual(await read('start',...research,'--shadow-minutes','2'),{id:runId});
    await assert.rejects(invoke('start',...research,'--shadow-minutes','3'),/RUN_ID_CONFLICT/);
    let pending,report;
    await t.waitFor(async()=>{
      report=await read('get');
      pending=report.shadow;
      assert.ok(pending||['completed','failed','stopped'].includes(report.status));
    },{timeout:100_000,interval:250});
    assert.equal(pending?.status,'pending_evidence',JSON.stringify({status:report.status,error:report.error,shadow:pending}));
    assert.equal(pending.members.length,2);
    assert.equal(pending.members[0].factor.id,incumbentId);
    assert.ok(!pending.members[1].factor.parentRevisionIds.includes(incumbentId));
    assert.ok(BigInt(pending.window.startNs)>BigInt(pending.lockedAtNs));
    assert.equal(BigInt(pending.window.endExclusiveNs)-BigInt(pending.window.startNs),120_000_000_000n);

    const feed=spawn('python3',['-c',prospectiveFeed,catalog],{stdio:['ignore','ignore','pipe']});
    const feedClosed=once(feed,'close');
    let feedError='';
    feed.stderr.on('data',chunk=>{feedError+=chunk;});
    try{
      const waited=await read('wait','--wait-ms','165000','--interval-ms','250');
      assert.equal(waited.status,'completed',waited.error);
      assert.equal(waited.shadow.status,'complete',JSON.stringify({shadow:waited.shadow,feedError}));
      assert.equal(waited.shadow.evidenceId,pending.evidenceId);
      assert.deepEqual(waited.shadow.members,pending.members);
      assert.equal(waited.strategies,undefined);
      assert.equal(waited.generations.at(-1).rows.find(row=>row.id==='1.0')?.revisions.at(-1)?.code,derivative.code);
      const exported=await read('export','--ledger-limit','200');
      assert.deepEqual(exported.shadow,waited.shadow);
      assert.equal(exported.libraryAncestors.find(row=>row.id===incumbentId)?.code,baseline.code);
      const measured=exported.decisionLedger.rows.find(row=>row.members[1].pairedDeltaBps!=null);
      assert.ok(measured,'A decision has entry and exit observations for both members.');
      assert.ok(measured.barType&&measured.source.sourceVersion);
      const quoteMove=member=>{
        const {entryQuote:entry,exitQuote:exit}=member;
        assert.ok(entry?.sourceId&&entry.sourceVersion&&exit?.sourceId&&exit.sourceVersion);
        assert.ok(BigInt(entry.tsInitNs)>BigInt(measured.decisionNs));
        assert.ok(BigInt(exit.tsInitNs)>BigInt(member.dueExitNs));
        return member.action==='long'
          ?(Number(exit.bid)/Number(entry.ask)-1)*10_000
          :(1-Number(exit.ask)/Number(entry.bid))*10_000;
      };
      assert.ok(Math.abs(measured.members[1].pairedDeltaBps-(quoteMove(measured.members[1])-quoteMove(measured.members[0])))<1e-8);
      const next=await read('export','--ledger-offset','1','--ledger-limit','1');
      assert.deepEqual(next.decisionLedger.rows,exported.decisionLedger.rows.slice(1,2));
      await assert.rejects(access(join(dir,'receiver-called')),{code:'ENOENT'});
    }finally{feed.kill();await feedClosed;}
  }finally{server.process.kill('SIGTERM');await exited;}
});
