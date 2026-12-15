import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {ctx} from '../src/store.ts';
import {benchmarkGeneration,discoveryQuality,improvementVerdict,researchExamples,splitBenchmarkWindow,type BenchmarkResult,type BenchmarkReceipt,type Window} from '../src/factor-benchmark.ts';
import type {Driver,DriverConfig} from '../src/driver.ts';
import type {DiscoveredFactor} from '../src/factor-discovery.ts';
import {FactorRecord} from '../src/factor-library.ts';
import {factorExport} from '../src/evolution.ts';
import {strategyEvidence} from '../src/strategy.ts';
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
  const row={id:'child',parents:['old-a','old-b'],componentBranchIds:['peer'],revisions:[revision],direction:-1} as Candidate;
  const batches:string[][]=[];
  const driver={compare:async(factors,c)=>{
    batches.push(factors.map(f=>f.id));
    const child=factors.find(f=>f.id===row.id)!;
    assert.deepEqual(child.parentIds,row.parents);
    assert.deepEqual(child.componentBranchIds,c.benchmarkComparisons==='all'?['peer']:undefined);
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

test('benchmark discovery uses the recorded signs of both library and in-run parents',async()=>{
  const revision={...parent,stage:'generation'};
  const seed={id:'seed',revisions:[revision],direction:1 as const};
  const library={...parent,requestedParentIds:['saved'],direction:-1 as const,canDerive:true,reason:'',provenance:[]};
  const row={id:'child',parents:['saved',seed.id],revisions:[revision],direction:-1} as Candidate;
  const signs=new Map();
  const driver={compare:async factors=>{
    for(const f of factors)signs.set(f.id,f.direction);
    return {scope:{},standalone:[],comparisons:[]};
  }} as Driver;
  await benchmarkGeneration(driver,runConfig(),[row],[library],[seed],'discovery',windows,new AbortController().signal);
  assert.deepEqual(Object.fromEntries(signs),{[library.id]:-1,seed:1,child:-1});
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
    (r:BenchmarkResult)=>{r.scope.warmupSeconds=3600;},
    (r:BenchmarkResult)=>{r.scope.labelClockNs=['100','200'];},
    (r:BenchmarkResult)=>{r.scope.decisionRoster={instruments:{'ONE.SIP':[['100','200']]}};},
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

test('native warm-up keeps the discovery and confirmation scoring boundaries',async t=>{
  const labelClockNs=[span.startNs,windows.confirmation.startNs,span.endExclusiveNs];
  const app=await workflow(t,{describe,prepare:async c=>{
    const data=await prepare(c);
    assert.equal(c.warmupSeconds,60);
    assert.deepEqual(c.labelClockNs,labelClockNs);
    Object.assign(data.preparedBenchmarkReceipt.spec,{warmupSeconds:c.warmupSeconds,maxLabelAgeSeconds:0,labelClockNs:[...labelClockNs]});
    return {...data,warmupSeconds:c.warmupSeconds,warmupRows:3,inputStartNs:String(BigInt(c.benchmarkWindow!.startNs)-60_000_000_000n)};
  },compare:async(...args)=>{
    const result=await compare(...args);
    const {warmupSeconds,maxLabelAgeSeconds,labelClockNs}=args[1];
    Object.assign(result.scope,{warmupSeconds,maxLabelAgeSeconds,labelClockNs});
    return result;
  }});
  await app.wait(await app.start(runConfig('test',{warmupSeconds:60,maxLabelAgeSeconds:0,labelClockNs,data:{data_cls:'Bar'}})));
  const run=await app.read(),row=run.generations[0].rows[0];
  assert.deepEqual(run.benchmarkWindows,windows);
  assert.notEqual(run.confirmationCoverage?.inputStartNs,run.discoveryCoverage?.inputStartNs);
  assert.equal(row.confirmation?.status,'passed');
  const saved=await app.h.snapshot(FactorRecord,row.revisions.at(-1)!.libraryId!,ctx);
  assert.equal(saved?.evaluation?.scope.start,windows.discovery.startNs);
  assert.equal(saved?.evaluation?.scope.end,windows.discovery.endExclusiveNs);
  assert.equal(saved?.evaluation?.scope.warmupSeconds,60);
  assert.deepEqual(saved?.evaluation?.scope.labelClockNs,labelClockNs);
  assert.equal(saved?.evaluation?.scope.warmupRows,3);
  assert.equal(saved?.evaluation?.scope.inputStartNs,run.discoveryCoverage?.inputStartNs);
  assert.equal(saved?.sourceEndNs,span.endExclusiveNs);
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

test('open research sees discovery controls, compares seeds by default, and cannot promote a control loss',async t=>{
  const prompts=new Map<string,string>();
  const app=await workflow(t,{describe,prepare,
    compare:async(...args)=>{
      const [factors,c]=args;
      const result=await compare(...args);
      if(!factors.length){
        assert.equal(c.benchmarkPhase,'discovery');
        result.standalone[1].rawSelectionScores=scores(-.04);
      }else{
        const pair=result.comparisons[1];
        pair.status='no_gain';
        pair.candidate!.scores=scores(.1);
        pair.delta!.rank_ic=-.025;
      }
      return result;
    }},async(...args)=>{prompts.set(args[2],args[3]);return success(...args);});
  const c=runConfig('test',{direction:''});
  await app.wait(await app.start(c));
  const run=await app.read(),[g]=run.generations;
  assert.deepEqual(app.reports,[]);
  assert.match(prompts.get('lead:0')!,/"rawRankIC":-0.04/);
  assert.match(prompts.get('0.0:generation:research')!,/"rawRankIC":-0.04/);
  assert.doesNotMatch(prompts.get('0.0:generation')!,/discoveryControls/);
  assert.equal(g.reasons['0.0'],'DISCOVERY_COMPARISON');
  assert.equal(g.feedback.sample.negative[0].discoveryBenchmark?.quality?.minGain,-.025);
  assert.deepEqual(run.confirmationShortlist,[]);
  assert.equal(run.confirmationCoverage,undefined);
  assert.ok(!prompts.has('0.0:promotion'));
});

test('scheduled panel penalties use measured overlap across days regardless of the maximum horizon',async()=>{
  const row={id:'child'} as Candidate;
  const discovery=await compare([{id:row.id,kind:'candidate',code:'child'}],runConfig(),new AbortController().signal,'cross_sectional');
  for(const pair of discovery.comparisons)pair.stability={days:20,meanGain:.125,standardError:.01};
  const group={evaluationMode:'cross_sectional' as const,required:{child:controls},discovery};
  const adjusted=()=>discoveryQuality(row,group,4)?.adjustedGain;
  discovery.scope.horizon=1440;
  assert.equal(adjusted(),undefined);
  discovery.scope.labelClockNs=['100','200'];
  assert.equal(discoveryQuality(row,{...group,evaluationMode:'time_series'},4)?.adjustedGain,undefined);
  const gain=adjusted();
  assert.equal(gain,.125-.01*Math.sqrt(2*Math.log(4)));
  discovery.scope.horizon=1439;
  assert.equal(adjusted(),gain);
  discovery.comparisons[0].stability!.overlappingDays=true;
  assert.equal(adjusted(),undefined);
});

test('the weakest daily control gain ranks seeds across directions, and a holdout loss removes the winner',async t=>{
  const app=await workflow(t,{describe,prepare,
    score:async code=>({scores:scores(code==='0.0'?.3:.1)}),
    compare:async(...args)=>{
      const result=await compare(...args);
      for(const pair of result.comparisons){
        const volatile=pair.referenceId===controls[1]&&pair.candidateId==='0.0';
        pair.stability={days:20,meanGain:.125,standardError:volatile?.12:.01};
        if(args[1].benchmarkPhase==='confirmation'&&pair.referenceId===controls[0]){
          pair.status='no_gain';
          pair.reference!.scores=scores(.3);
          pair.delta!.rank_ic=-.05;
        }
      }
      return result;
    }});
  const c=runConfig('test',{benchmarkComparisons:'all'});
  Object.assign(c.rules,{initial:2,parents:1});
  await app.wait(await app.start(c));
  const run=await app.read(),[g]=run.generations;
  assert.deepEqual(app.reports,[]);
  assert.deepEqual(g.selection.groups[0].ordered,['0.1','0.0']);
  assert.equal(g.selection.groups[0].rankingMetric,'pairedGain');
  assert.deepEqual(g.rows[0].discoveryBenchmark?.quality,{trials:4,minGain:.125,adjustedGain:.125-.12*Math.sqrt(2*Math.log(4))});
  assert.deepEqual(run.confirmationShortlist?.map(item=>item.id),['0.1']);
  assert.equal(g.rows[1].confirmation?.status,'passed');
  assert.equal(g.rows[1].benchmark?.status,'unsupported');
  assert.equal(g.reasons['0.1'],'COMPARISON_UNCONFIRMED');
  assert.deepEqual(g.elites,[]);
});

test('recycled and unmeasurable seeds cannot teach the next generation that they won',async t=>{
  const app=await workflow(t,{describe,prepare,
    compare:async(...args)=>{
      const result=await compare(...args);
      for(const p of result.comparisons){
        if(p.candidateId==='0.0')p.status='recycled';
        if(p.candidateId==='0.1'){p.status='unavailable';delete p.delta;}
      }
      return result;
    }});
  const c=runConfig();
  Object.assign(c.rules,{generations:2,initial:2});
  await app.wait(await app.start(c));
  const [first,second]=(await app.read()).generations;
  assert.deepEqual(first.parents,[]);
  assert.deepEqual(first.feedback.sample.positive,[]);
  assert.equal(first.feedback.sample.negative.length,2);
  assert.ok(second.rows.every(row=>!row.parents.length));
  assert.equal(second.rows[0].discoveryBenchmark?.quality?.trials,8);
});

test('a mutation must also beat its scored crossover, including on holdout',async t=>{
  const phases:string[]=[];
  const app=await workflow(t,{describe,prepare,
    score:async code=>({scores:scores(code==='mutated'?.35:.2)}),
    compare:async(...args)=>{
      const [factors,c]=args;
      const result=await compare(...args);
      const child=factors.find(f=>f.code==='mutated');
      if(child){
        const draft=factors.find(f=>f.id==='1.2@1')!;
        assert.equal(draft.code,'1.2');
        assert.equal(draft.direction,1);
        assert.equal(child.parentIds?.length,3);
        assert.ok(child.parentIds?.includes(draft.id));
        phases.push(c.benchmarkPhase!);
        if(c.benchmarkPhase==='confirmation')
          result.comparisons.find(p=>p.candidateId===child.id&&p.referenceId===draft.id)!.status='recycled';
      }
      return result;
    }},async(...args)=>{
      const reply=JSON.parse(await success(...args));
      if(args[2]==='1.2:mutation:research')reply.formula='price + lag(price, 2)';
      if(args[2]==='1.2:mutation')reply.code='mutated';
      return JSON.stringify(reply);
    });
  const c=runConfig();
  Object.assign(c.rules,{initial:2,children:3,generations:2,qualified:0,elite:0,parents:2});
  await app.wait(await app.start(c));
  const g=(await app.read()).generations[1];
  assert.deepEqual(app.reports,[]);
  assert.deepEqual(phases,['discovery','confirmation']);
  assert.equal(g.rows[2].discoveryBenchmark?.quality?.trials,12);
  assert.match(g.rows[2].benchmark!.detail,/1\.2@1 · RECYCLED/);
  assert.ok(!g.elites.includes('1.2'));
});

test('a discovery winner remains eligible across generations without a second submission or a new direction',async t=>{
  const measured:string[]=[];
  const app=await workflow(t,{describe,prepare,compare:async(...args)=>{
    const result=await compare(...args);
    if(args[1].benchmarkPhase==='confirmation')measured.push(...args[0].filter(f=>f.kind==='candidate').map(f=>f.id));
    for(const p of result.comparisons)p.stability={days:10,meanGain:.125,standardError:p.candidateId==='0.0'?.01:.04};
    return result;
  }});
  const c=runConfig();
  Object.assign(c.rules,{generations:2,parents:1});
  await app.wait(await app.start(c));
  await app.restart();
  const run=await app.read(),[first,last]=run.generations;
  assert.deepEqual(app.reports,[]);
  assert.deepEqual(measured,['0.0']);
  assert.equal(run.candidateSubmissions,2);
  assert.deepEqual(run.measurements,{distinctImplementations:2,passed:1,admitted:1});
  assert.deepEqual(run.generations.flatMap(g=>g.rows.map(r=>r.id)),['0.0','1.0']);
  assert.deepEqual(last.elites,['0.0']);
  assert.equal(first.rows[0].promotion?.status,'confirmed');
  assert.equal(first.rows[0].discoveryBenchmark?.quality?.trials,4);
  assert.equal(last.selection.controlGains?.['0.0'].trials,4);
  const exported=factorExport(run);
  assert.deepEqual(exported.factors.map(f=>f.id),['0.0']);
  assert.deepEqual(exported.factors[0].holdoutChecks?.map(p=>p.referenceId),controls);
  assert.deepEqual(strategyEvidence(run)[0].holdoutChecks,exported.factors[0].holdoutChecks);
  assert.deepEqual(strategyEvidence(run)[0].discoveryQuality,first.rows[0].discoveryBenchmark?.quality);
  assert.ok(!Object.hasOwn(exported.factors[0],'topLongQuote'));
  assert.deepEqual(exported.benchmarks.at(-1)?.selection,last.selection);
  assert.deepEqual(strategyEvidence(run).map(f=>[f.id,f.rank]),[['0.0',1]]);
  assert.equal(first.benchmarks?.[0].confirmation?.comparisons[0].candidateId,'0.0');
  assert.equal(last.benchmarks?.[0].confirmation,undefined);
  const entry=await app.h.snapshot(FactorRecord,first.rows[0].revisions.at(-1)!.libraryId!,ctx);
  assert.equal(entry?.validation,'eligible');
  assert.equal(entry?.benchmark?.status,'supported');
});

test('review and strategy keep supported raw scores separate from all-stream scores and paired gains',async t=>{
  let review='';
  const stability={days:57,meanGain:.08};
  const marks={meanGap:.02,meanOpenToClose:-.01,meanCloseToClose:.0098};
  const topLongBar={decisions:20,measured:18,...marks};
  const pairedLeaders={decisions:18,measured:16,candidate:marks,reference:marks,
    difference:{meanGap:0,meanOpenToClose:0,meanCloseToClose:0}};
  const app=await workflow(t,{describe,prepare,score:async()=>({scores:scores(.1),selectionScores:scores(-.2)}),
    compare:async(...args)=>{
      const result=await compare(...args);
      const item=result.standalone.find(f=>f.kind==='candidate')!;
      Object.assign(item,{direction:-1,rawScores:scores(.1),rawSelectionScores:scores(-.2),topLongBar});
      for(const pair of result.comparisons)pair.candidate!.direction=-1;
      result.comparisons.push({candidateId:item.id,referenceId:'control:displayed-imbalance',referenceKind:'control',
        diagnostic:true,status:'unavailable',reason:'No supported direction',reference:{direction:-1},
        coverage:{pairedRows:360,scoredRows:356},delta:{rank_ic:.08},stability,pairedLeaders});
      return result;
    }},async(...args)=>{
      if(args[2].endsWith(':promotion'))review=args[3];
      return success(...args);
    });
  await app.wait(await app.start(runConfig()));
  const run=await app.read(),strategy=strategyEvidence(run)[0];
  const {prediction}=JSON.parse(review.split('\n').at(-1)!);
  for(const row of [prediction,strategy]){
    assert.deepEqual(row.topLongBar,{discovery:topLongBar,confirmation:topLongBar});
    assert.equal(row.rawScores.rank_ic,.1);
    assert.equal(row.rawSelectionScores.rank_ic,-.2);
    assert.equal(row.selectionScores.rank_ic,.2);
    assert.equal(row.direction,-1);
  }
  const diagnostic={referenceId:'control:displayed-imbalance',referenceKind:'control',diagnostic:true,status:'unavailable',reason:'No supported direction',
    referenceDirection:-1,rankGain:.08,pairedRows:360,scoredRows:356,stability,pairedLeaders};
  assert.match(review,/meanOpenToClose/);
  assert.deepEqual(factorExport(run).factors[0].topLongBar,prediction.topLongBar);
  assert.deepEqual(strategy.holdoutChecks?.at(-1),diagnostic);
  assert.deepEqual(run.generations[0].feedback.sample.positive[0].comparisons.at(-1),diagnostic);
});

test('promotion, export and strategy preserve the signed long marks and missing outcomes',async t=>{
  const discovery={decisions:12,measured:8,meanMidpoint:.001,meanAskToBid:-.002,matchedUniverse:{measured:0}};
  const confirmation={decisions:5,measured:0,meanMidpoint:null,meanAskToBid:null};
  let review='';
  const app=await workflow(t,{describe,prepare:async c=>{
    const data=await prepare(c);
    data.preparedBenchmarkReceipt.modes=['cross_sectional'];
    return {...data,fieldCatalog:{cross_sectional:prepared.fieldCatalog.time_series}};
  },score:async()=>({scores:scores(-.2)}),compare:async(...args)=>{
    const result=await compare(...args);
    const item=result.standalone.find(f=>f.kind==='candidate')!;
    item.direction=-1;
    item.rawScores=scores(-.2);
    item.topLongQuote=args[1].benchmarkPhase==='discovery'?discovery:confirmation;
    for(const pair of result.comparisons)pair.candidate!.direction=-1;
    return result;
  }},async(...args)=>{
    if(args[2].endsWith(':promotion'))review=args[3];
    return success(...args);
  });
  await app.wait(await app.start(runConfig('test',{evaluationMode:'cross_sectional'})));
  const run=await app.read();
  assert.match(review,/meanMidpoint vs meanAskToBid/);
  const {prediction}=JSON.parse(review.split('\n').at(-1)!);
  assert.equal(prediction.direction,-1);
  assert.deepEqual(prediction.topLongQuote,{discovery,confirmation});
  assert.deepEqual(factorExport(run).factors[0].topLongQuote,prediction.topLongQuote);
  assert.deepEqual(strategyEvidence(run)[0].topLongQuote,prediction.topLongQuote);
  run.generations[0].benchmarks![0].confirmation!.standalone.find(f=>f.kind==='candidate')!.direction=1;
  assert.deepEqual(strategyEvidence(run)[0].topLongQuote,{discovery});
});

test('a finalist and its parent keep separate comparisons when both reach the holdout',async t=>{
  const app=await workflow(t,{describe,prepare,compare});
  const c=runConfig();
  Object.assign(c.rules,{generations:2,parents:2,qualified:0,elite:0});
  await app.wait(await app.start(c));
  const run=await app.read();
  assert.deepEqual(app.reports,[]);
  assert.deepEqual(run.measurements,{distinctImplementations:2,passed:2,admitted:2});
  const {factors}=factorExport(run);
  assert.deepEqual(factors.map(f=>f.id),['0.0','1.0']);
  assert.deepEqual(factors[0].holdoutChecks?.map(c=>c.referenceId),controls);
  assert.deepEqual(factors[1].holdoutChecks?.map(c=>c.referenceId),['0.0',...controls]);
});
