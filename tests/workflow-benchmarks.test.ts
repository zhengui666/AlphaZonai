import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import {benchmarkGeneration,improvementVerdict,researchExamples,splitBenchmarkWindow,type BenchmarkResult,type BenchmarkReceipt,type Window} from '../src/factor-benchmark.ts';
import type {Driver,DriverConfig} from '../src/driver.ts';
import type {DiscoveredFactor} from '../src/factor-discovery.ts';
import {FactorRecord} from '../src/factor-library.ts';
import {installPublicFactors,publicFactorPins} from '../src/factor-parents.ts';
import type {Candidate} from '../src/method.ts';
import {setRunParallel} from '../src/run-state.ts';
import {config as runConfig,prepared,scores,success,until,workflow} from './workflow-fixture.ts';

const parent={id:'change-parent',name:'Price change',formula:'price',hypothesis:'Price change predicts returns.',
  code:'def factor(df):\n    return df.price',evaluationMode:'time_series' as const,inputs:{fields:['price']}};
const controls=['control:price-level','control:one-step-return'];
const span={startNs:'1000000000000000001',endExclusiveNs:'1000000000000004001'};
const windows=splitBenchmarkWindow(span)!;
const describe=async()=>({...span,queryWindow:span});

test('a crossover compares both direct parents and only adds unrelated references on request',async()=>{
  const revision={...parent,stage:'generation'};
  const parents=['old-a','old-b','unused'].map(id=>({id,revisions:[revision]}));
  const row={id:'child',parents:['old-a','old-b'],revisions:[revision],direction:-1} as Candidate;
  const batches:string[][]=[];
  const driver={compare:async(factors,c)=>{
    batches.push(factors.map(f=>f.id));
    const child=factors.find(f=>f.id===row.id)!;
    assert.deepEqual(child.parentIds,row.parents);
    assert.equal(child.direction,-1);
    return {scope:{},standalone:[],comparisons:[]};
  }} as Driver;
  for(const config of [{},{benchmarkComparisons:'all'}])
    await benchmarkGeneration(driver,{...runConfig(),...config},[row],[],parents,'discovery',windows,new AbortController().signal);
  const missing=await benchmarkGeneration(driver,runConfig(),[row],[],parents.slice(0,1),'discovery',windows,new AbortController().signal);
  assert.ok(missing[0].required?.child.includes('old-b'));
  assert.deepEqual(batches.pop(),['old-a','child']);
  assert.deepEqual(batches,[['old-a','old-b','child'],['old-a','old-b','unused','child']]);
});

test('the Lead sees compatible text-only inspiration and frozen definitions with independent source dates',()=>{
  const publicSource={kind:'public' as const,location:'https://example.com/factors'};
  const baseline:DiscoveredFactor={...parent,canDerive:false,reason:'Matching hypothesis.',provenance:[publicSource]};
  const source={id:'note',name:'Paper reference',status:'inspiration' as const,reason:'No code',hypothesis:'Opening prices matter.',provenance:[publicSource]};
  const library={selected:[baseline],skipped:[source,{...source,id:'future-run',provenance:[{kind:'run' as const,location:'run',endExclusiveNs:span.endExclusiveNs}]},
    {...source,id:'missing-field',inputs:{fields:['volume']}}]};
  const descriptions=researchExamples(library,windows.confirmation,{featureColumns:['price']});
  assert.deepEqual(descriptions.map(d=>[d.id,d.use]),[[parent.id,'unchanged baseline'],['note','inspiration only']]);
  assert.equal(descriptions[1].citation,publicSource.location);
  const papers=Array.from({length:9},(_,i)=>({...source,id:'paper-'+i,provenance:[{...publicSource,location:publicSource.location+'/'+i}]}));
  const target=papers.at(-1)!;
  assert.equal(researchExamples({selected:[baseline],skipped:papers},windows.confirmation,{featureColumns:['price']},
    [target.provenance[0].location])[0].id,target.id);
});

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const fixedId='control:trailing-return:5';
function receipt(phase:string,window:Window,fixedReturnControlLag?:number):BenchmarkReceipt{
  return {schema:1,modes:['time_series'],spec:{benchmarkPhase:phase,benchmarkWindow:window,horizon:1,
    ...(fixedReturnControlLag&&{fixedReturnControlLag})},digest:hash(phase)};
}
async function prepare(c:DriverConfig){
  return {...prepared,...c.benchmarkWindow,snapshotId:c.benchmarkPhase,
    preparedBenchmarkReceipt:receipt(c.benchmarkPhase!,c.benchmarkWindow!,c.fixedReturnControlLag)};
}
// Fixture responses follow the same directional and receipt checks as the trusted driver.
const compare:NonNullable<Driver['compare']>=async(factors,c,_signal,evaluationMode)=>{
  const fixed=c.fixedReturnControlLag?[fixedId]:[];
  const candidates=factors.filter(f=>f.kind==='candidate');
  const refs=factors.filter(f=>f.kind==='baseline');
  const references=[...refs,...[...controls,...fixed].map(id=>({kind:'control' as const,id,code:id}))];
  return {scope:{evaluationMode,benchmarkWindow:c.benchmarkWindow!,horizon:1,verifiedBenchmarkReceipt:c.preparedBenchmarkReceipt!},
    standalone:[...references,...candidates].map(f=>({...f,version:'2',direction:1,definitionDigest:hash(f.code),
      rawScores:scores(),scores:scores(),coverage:{sufficientSupport:true}})),
    comparisons:candidates.flatMap(f=>references.map(ref=>({
      candidateId:f.id,referenceId:ref.id,referenceKind:ref.kind,status:'better',
      candidate:{direction:1,scores:scores(.25)},reference:{direction:1,scores:scores(.125)},delta:{rank_ic:.125},
      coverage:{scoredRows:20,pairedRows:20,factorIds:[f.id,ref.id],sufficientSupport:true},
    })))};
};

test('both windows must match their own receipts, reference set, directions and arithmetic',async()=>{
  const baseline:DiscoveredFactor={...parent,canDerive:true,reason:'direct parent',provenance:[{kind:'public',location:'library'}]};
  const row={id:'0.1',baselineId:parent.id,direction:1} as Candidate;
  const prepared={discovery:receipt('discovery',windows.discovery,5),confirmation:receipt('confirmation',windows.confirmation,5)};
  const fixture=async(phase:'discovery'|'confirmation')=>compare([
    {...parent,kind:'baseline'},{id:row.id,kind:'candidate',code:'child',direction:1}],
    {...runConfig(),fixedReturnControlLag:5,benchmarkWindow:windows[phase],preparedBenchmarkReceipt:prepared[phase]},
    new AbortController().signal,'time_series');
  const discovery=await fixture('discovery'),confirmation=await fixture('confirmation');
  const check=(result:BenchmarkResult,onlyDiscovery=false)=>improvementVerdict(row,baseline,
    {evaluationMode:'time_series',prepared,discovery,confirmation:result},windows,[parent.id],onlyDiscovery,5);
  assert.equal(check(confirmation).status,'supported');
  for(const mutate of [
    (r:BenchmarkResult)=>{r.scope.verifiedBenchmarkReceipt=prepared.discovery;},
    (r:BenchmarkResult)=>{r.standalone=r.standalone.filter(f=>f.id!==controls[0]);r.comparisons=r.comparisons.filter(p=>p.referenceId!==controls[0]);},
    (r:BenchmarkResult)=>{r.standalone.find(f=>f.id===fixedId)!.version='1';},
    (r:BenchmarkResult)=>{r.standalone.find(f=>f.id===controls[0])!.code='drift';},
    (r:BenchmarkResult)=>{r.standalone.find(f=>f.id===row.id)!.definitionDigest=hash('other');},
    (r:BenchmarkResult)=>{r.standalone[0].direction=-1;},
    (r:BenchmarkResult)=>{r.comparisons[0].candidate!.direction=-1;},
    (r:BenchmarkResult)=>{r.comparisons.push(r.comparisons[0]);},
    (r:BenchmarkResult)=>{r.comparisons[0].delta!.rank_ic=.95;},
    (r:BenchmarkResult)=>{r.comparisons[0].coverage!.sufficientSupport=false;},
    (r:BenchmarkResult)=>{r.comparisons[0].coverage!.factorIds=[row.id];},
  ]){
    const result=structuredClone(confirmation);
    mutate(result);
    assert.equal(check(result,true).status,'supported');
    assert.equal(check(result).status,'unconfirmed',String(mutate));
  }
  baseline.provenance.push({kind:'run',location:'prior',endExclusiveNs:span.endExclusiveNs});
  assert.equal(check(confirmation).status,'unconfirmed');
  baseline.provenance[1].endExclusiveNs='unreadable';
  assert.equal(check(confirmation).status,'unconfirmed');
  baseline.provenance[1].endExclusiveNs=windows.discovery.endExclusiveNs;
  const rejected=structuredClone(confirmation);
  rejected.comparisons[1].status='recycled';
  assert.equal(check(rejected).status,'unsupported');
});

test('a fixed control never promotes a discovery-only gain, and holdout is only read after the persisted shortlist',async t=>{
  const measured:string[][]=[],requests:string[]=[];
  const app=await workflow(t,{describe,
    prepare:async c=>{
      if(c.benchmarkPhase==='confirmation'){
        const run=await app.read();
        assert.deepEqual(run.confirmationShortlist?.map(item=>item.id),['0.2']);
        assert.ok(requests.every(id=>!id.includes('promotion')));
      }
      return prepare(c);
    },
    score:async code=>({scores:scores(.1+Number(code.split('.')[1])*.1)}),
    compare:async(factors,c,signal,mode)=>{
      measured.push(factors.filter(f=>f.kind==='candidate').map(f=>f.id));
      return compare(factors,c,signal,mode);
    }},async(...args)=>{requests.push(args[2]);return success(...args);});
  const c=runConfig('test',{fixedReturnControlLag:5});
  Object.assign(c.rules,{initial:3,parents:1});
  const task=await app.start(c);
  await app.wait(task);
  const run=await app.read();
  assert.deepEqual(app.reports,[]);
  const [g]=run.generations;
  assert.deepEqual(measured,[['0.0','0.1','0.2'],['0.2']]);
  assert.deepEqual(g.elites,['0.2']);
  assert.equal(g.rows[0].discoveryBenchmark?.status,'supported');
  assert.equal(g.rows[0].benchmark?.status,'unconfirmed');
  assert.equal(g.rows[0].confirmation?.status,'unconfirmed');
  assert.equal(g.rows[2].benchmark?.status,'supported');
  assert.equal(g.rows[2].confirmation?.status,'passed');
  assert.deepEqual(requests.filter(id=>id.includes('promotion')),['0.2:promotion']);
  assert.deepEqual(run.measurements,{admitted:1,passed:1,distinctImplementations:3});
  for(const row of g.rows){
    const record=await app.h.snapshot(FactorRecord,row.revisions.at(-1)!.libraryId!,ctx);
    assert.equal(record?.benchmark?.status,row.benchmark?.status);
    assert.deepEqual(record?.confirmation,row.confirmation);
    assert.equal(record?.sourceEndNs,span.endExclusiveNs);
  }
});

test('a strong discovery direction cannot flip on holdout, and vetoes cannot backfill discovery losers',async t=>{
  const measured:string[]=[];
  const app=await workflow(t,{describe,prepare,
    score:async(code,c)=>{
      const confirmation=c.benchmarkPhase==='confirmation';
      if(confirmation)measured.push(code);
      const rank=code==='0.2'?.8:code==='0.1'?.6:.4;
      return {scores:scores(.2),selectionScores:scores(confirmation&&code==='0.2'?rank:-rank)};
    }},async(...args)=>args[2]==='0.1:promotion'?
      JSON.stringify({codeQuality:{pass:true},logic:{pass:false,reason:'Independent fixture veto.'}}):success(...args));
  const c=runConfig();
  Object.assign(c.rules,{initial:3,parents:2,qualified:.33,elite:.33});
  await app.wait(await app.start(c));
  const [g]=(await app.read()).generations;
  assert.deepEqual(measured,['0.1','0.2']);
  assert.deepEqual(g.selection.groups[0].ordered,['0.2','0.1','0.0']);
  assert.deepEqual(g.selection.groups[0].parents,['0.2','0.1']);
  assert.deepEqual(g.elites,[]);
  assert.equal(g.rows[2].direction,-1);
  assert.equal(g.rows[2].confirmation?.direction,-1);
  assert.equal(g.rows[2].confirmation?.status,'failed');
  assert.equal(g.rows[1].promotion?.status,'rejected');
  assert.equal(g.rows[0].promotion,undefined);
});

test('explicit public parents stay immutable and carry library lineage into the first generation',async t=>{
  const pin=publicFactorPins.find(p=>p.evaluationMode==='time_series'&&p.name==='Alpha #101')!;
  const app=await workflow(t,{describe,prepare,compare});
  await app.root.commit(tx=>installPublicFactors(tx),ctx);
  const c=runConfig('test',{parentRevisionIds:[pin.id]});
  await app.wait(await app.start(c));
  const run=await app.read();
  assert.deepEqual(app.reports,[]);
  assert.deepEqual(run.parentSelection?.eligible,[pin.id],JSON.stringify({parents:run.parentSelection,library:run.factorLibrary}));
  assert.equal(run.factorLibrary?.selected[0].canDerive,true);
  const [row]=run.generations[0].rows;
  assert.equal(row.operation,'mutation');
  assert.deepEqual(row.revisions[0].parentLibraryIds,[pin.id]);
  assert.equal(row.benchmark?.status,'supported');
  assert.equal((await app.h.snapshot(FactorRecord,pin.id,ctx))?.code,pin.code);
});

test('promotion accounting is stable across 8 to 2 to automatic admission, and confirmation respects the current cap',async t=>{
  const starts:string[]=[];
  const gates=Array.from({length:10},()=>Promise.withResolvers<void>());
  let active=0,max=0;
  const app=await workflow(t,{describe,
    prepare:async c=>{
      if(c.benchmarkPhase==='confirmation')await app.root.commit(tx=>setRunParallel(tx,'test',2),ctx);
      return prepare(c);
    },
    score:async(code,c)=>{
      if(c.benchmarkPhase==='confirmation'){
        assert.equal(c.rules.parallel,2);
        max=Math.max(++active,max);
        await new Promise(resolve=>setTimeout(resolve,4));
        active--;
        if(code==='0.9')await app.root.commit(tx=>setRunParallel(tx,'test',8),ctx);
      }
      return {scores:scores(.1+.02*Number(code.split('.')[1]))};
    }},async(...args)=>{
      if(args[2].endsWith(':promotion')){
        const i=starts.length;
        starts.push(args[2]);
        await gates[i].promise;
      }
      return success(...args);
    });
  const c=runConfig();Object.assign(c.rules,{initial:10,parents:10,qualified:0,elite:0,parallel:8});
  const task=await app.start(c);
  await until(()=>starts.length===8);
  assert.equal(max,2);
  await app.root.commit(tx=>setRunParallel(tx,'test',2),ctx);
  gates[0].resolve();
  await until(async()=>(await app.read()).progress?.promotion?.completed===1);
  assert.deepEqual((await app.read()).progress?.promotion,{completed:1,total:10});
  assert.equal(starts.length,8);
  await app.root.commit(tx=>setRunParallel(tx,'test',null),ctx);
  gates[1].resolve();
  await until(()=>starts.length===10);
  for(const gate of gates)gate.resolve();
  await app.wait(task);
  assert.equal((await app.read()).generations[0].elites.length,10);
  assert.deepEqual((await app.read()).progress?.promotion,{completed:10,total:10});
});

test('discovery losses and missing controls retain their distinct reasons, even in earlier generations',async t=>{
  const app=await workflow(t,{describe,prepare,
    compare:async(...args)=>{
      const result=await compare(...args);
      result.comparisons=result.comparisons.filter(pair=>!(pair.candidateId.endsWith('.1')&&pair.referenceId===fixedId));
      for(const pair of result.comparisons)if(pair.referenceId===fixedId)pair.status='recycled';
      return result;
    }});
  const c=runConfig('test',{fixedReturnControlLag:5});
  Object.assign(c.rules,{generations:2,initial:2,parents:2,qualified:0,elite:0});
  await app.wait(await app.start(c));
  const run=await app.read();
  assert.equal(run.generations.length,2);
  for(const g of run.generations){
    assert.deepEqual(g.elites,[]);
    assert.equal(g.rows[0].benchmark?.status,'unsupported');
    assert.match(g.rows[0].benchmark!.detail,/RECYCLED/);
    assert.equal(g.rows[1].benchmark?.status,'unconfirmed');
    assert.match(g.rows[1].benchmark!.detail,/PAIR_MISSING_OR_DUPLICATE/);
  }
  assert.deepEqual(run.confirmationShortlist,[]);
  assert.equal(run.confirmationCoverage,undefined);
});
