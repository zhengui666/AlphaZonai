import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ctx} from '../src/store.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {workflowJob} from '../src/store.ts';
import {RunIndex,RunRecord,controlRun,confirmCleanup,editRun,reconcileRuns,setRunParallel} from '../src/run-state.ts';
import {generationPlan} from '../src/planning.ts';
import {config,prepared,scores,startRun,success,until,workflow} from './workflow-fixture.ts';

test('SQLite commits pause twice in generation zero, rejects stale resumes, and reopens a sleeping task',async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const calls:string[]=[];
  const app=await workflow(t,{},async(...args)=>{
    calls.push(args[2]);
    if(args[2]==='lead:0'){entered.resolve();await release.promise;}
    return success(...args);
  });
  const task=await app.root.commit(async tx=>{
    const id=await startRun(tx,app.Run,config());
    (await editRun(tx,'test')).status='pausing';
    return id;
  },ctx);
  app.h.resume();
  const act=async(command:'pause'|'resume',seq?:number)=>{
    const result=await app.root.commit(tx=>controlRun(tx,'test',command,seq),ctx);
    app.h.resume();
    return result;
  };
  await until(async()=> (await app.read()).status==='paused');
  assert.equal((await app.read()).waitingFor,'test:1');
  assert.equal(await act('resume',1),true);
  await entered.promise;
  assert.equal(await act('resume',1),true);
  await act('pause');
  release.resolve();
  await until(async()=> (await app.read()).status==='paused');
  await app.restart();
  assert.equal((await app.read()).waitingFor,'test:2');
  assert.equal(await act('resume',1),false);
  assert.equal((await app.read()).status,'paused');
  assert.equal(await act('resume',2),true);
  assert.equal((await app.wait(task)).status,'completed');
  const run=await app.read();
  assert.equal(run.status,'completed');
  assert.equal(run.waitingFor,undefined);
  assert.equal(run.pauseSeq,2);
  assert.equal(run.modelSubmissions,calls.length);
  assert.equal(run.generations.length,1);
  assert.deepEqual(run.generations[0].elites,['0.0']);
  assert.equal(await act('pause'),false);
  assert.deepEqual(app.reports,[]);
});

test('a pending pause can be withdrawn before a boundary without consuming a signal',async t=>{
  const ready=Promise.withResolvers<void>();
  const app=await workflow(t,{prepare:async()=>{await ready.promise;return prepared;}});
  const id=await app.start();
  await app.root.commit(async tx=>{
    await controlRun(tx,'test','pause');
    assert.equal(await controlRun(tx,'test','resume',0),true);
  },ctx);
  ready.resolve();
  await app.wait(id);
  assert.equal((await app.read()).pauseSeq,undefined);
  assert.equal((await app.read()).status,'completed');
});

test('Record updates notify only their own run, and never copy model output to the index',async t=>{
  const app=await workflow(t);
  await Promise.all(['a','b'].map(async id=>app.wait(await app.start(config(id)))));
  const a=await app.h.watch(RunRecord,'a',ctx);
  const index=await app.h.watch(RunIndex,ctx);
  const changed:string[]=[];
  a!.start(()=>{changed.push('a');});index!.start(()=>{changed.push('index');});
  await app.root.commit(async tx=>{(await editRun(tx,'b')).progress!.timingsMs.wall=1234;},ctx);
  await delay(15);
  assert.deepEqual(changed,[]);
  assert.deepEqual(Object.keys(index!.value.runs.a).sort(),['created','current','direction','id','preset','status','stopReason']);
  assert.equal(index!.value.runs.a.status,'completed');
  assert.equal((await app.read('b')).progress!.timingsMs.wall,1234);
  const history=[(await app.read('a')).exposure!, (await app.read('b')).exposure!];
  assert.deepEqual(history.flatMap(h=>h.priorRuns),[]);
  assert.deepEqual(history.flatMap(h=>h.overlaps.filter(o=>o.phase==='confirmation').map(o=>o.query)),['unknown']);
  await a!.stop();await index!.stop();
});

test('failed phases reconcile with the scheduler, and release is retried only until acknowledged',async t=>{
  let releases=0;
  const app=await workflow(t,{release:async()=>{if(!releases++)throw Error('fixture failed cleanup');}});
  const id=await app.start();
  assert.equal((await app.wait(id)).status,'completed');
  const sync=()=>app.root.commit(tx=>reconcileRuns(tx),ctx);
  assert.deepEqual(await sync(),['test']);
  await app.driver.release!('test');
  await app.root.commit(tx=>confirmCleanup(tx,'test'),ctx);
  assert.deepEqual(await sync(),[]);
  assert.equal(releases,2);

  // Bypass the run's own finish handler by faulting in a separate task definition.
  const broken=workflowJob({name:'test.fixture.fault',initial:()=>({phase:'start' as const}),
    phases:{start:async()=>{throw Error('sensitive test trace');}},abort:async()=>{}});
  app.h.register(broken);
  const fault=await app.root.commit(async tx=>{
    const task=await tx.enqueue(broken,{});
    const run=await editRun(tx,'test');
    run.status='running';run.task=task;
    (await tx.edit(RunIndex)).runs.test.status='running';
    return task;
  },ctx);
  app.h.resume();
  assert.equal((await app.wait(fault)).status,'faulted');
  assert.deepEqual(await sync(),['test']);
  const result=await app.read();
  assert.equal(result.status,'failed');
  assert.equal(result.error,'TASK_FAULTED');
  assert.equal(result.generations.length,1);
  assert.equal(await app.root.commit(tx=>controlRun(tx,'test','resume'),ctx),false);
});

test('stop interrupts a busy candidate, closes the index, and prevents new work',async t=>{
  const score=Promise.withResolvers<void>();
  let releases=0;
  const app=await workflow(t,{release:async()=>{releases++;},score:async(_code,_c,signal)=>{
    score.resolve();await delay(15_000,undefined,{signal});throw Error('late');
  }});
  const task=await app.start();
  await score.promise;
  await app.h.abortJob(task,ctx);
  assert.equal((await app.wait(task)).status,'aborted');
  assert.equal((await app.read()).status,'stopped');
  assert.equal((await app.h.snapshot(RunIndex,ctx))!.runs.test.status,'stopped');
  assert.equal(releases,1);
  assert.equal(await app.root.commit(tx=>setRunParallel(tx,'test',2),ctx),false);
});

test('mixed infrastructure failures stop the first generation with a failed job outcome and counts',async t=>{
  const calls:string[]=[];
  const app=await workflow(t,{score:async code=>{throw Error(code==='0.0'?'QUANT_WORKER_FAILED':'EVALUATOR_TIMEOUT');}},
    async(...args)=>{calls.push(args[2]);return success(...args);});
  const c=config();Object.assign(c.rules,{initial:2,generations:3});
  const id=await app.start(c);
  const outcome=await app.wait(id);
  assert.equal(outcome.status,'failed');
  const run=await app.read();
  assert.equal(run.status,'failed');
  assert.equal(run.error,'QUANT_WORKER_FAILED');
  assert.deepEqual(run.generations[0].failures,{QUANT_WORKER_FAILED:1,EVALUATOR_TIMEOUT:1});
  assert.equal(run.generations[0].firstFailure?.stage,'evaluation');
  assert.equal(run.generations.length,1);
  assert.ok(!calls.some(id=>id.startsWith('feedback:')||id.startsWith('lead:1')));
});

test('persistent model format errors fail the run even if the candidate task handled them',async t=>{
  const app=await workflow(t,{},async(...args)=>args[4]==='research'?'invalid':success(...args));
  const c=config();c.rules.generations=3;
  assert.equal((await app.wait(await app.start(c))).status,'failed');
  const run=await app.read();
  assert.equal(run.error,'MODEL_FORMAT');
  assert.equal(run.modelSubmissions,4);
  assert.deepEqual(run.generations[0].failures,{MODEL_FORMAT:1});
});

test('proven insufficiency stops before planning, unknown facts still allow evaluation',async t=>{
  let attempts=0;
  const app=await workflow(t,{prepare:async c=>({...prepared,preflightFacts:{supportedModes:[],completeFields:[],
    modes:{time_series:{status:c.id==='empty'?'insufficient':'unknown',longestSeries:4}}}})},
    async(...args)=>{attempts++;return success(...args);});
  const id=await app.start(config('empty'));
  assert.equal((await app.wait(id)).status,'completed');
  assert.equal((await app.read('empty')).stopReason,'INSUFFICIENT_SUPPORT');
  assert.equal(attempts,0);
  await app.wait(await app.start(config('unknown')));
  assert.ok(attempts>0);
});

test('below-floor observations are negative only, reseed, and never request a summary',async t=>{
  const calls:string[]=[];
  const app=await workflow(t,{score:async()=>({scores:{...scores(.001),ic:.01}})},async(...args)=>{
    calls.push(args[2]);return success(...args);
  });
  const c=config();c.rules.generations=2;
  await app.wait(await app.start(c));
  const {generations,status}=await app.read();
  assert.equal(status,'completed');
  assert.equal(generations.length,2);
  assert.equal(generations[1].rows[0].operation,'inject');
  for(const g of generations){
    const {positive,negative}=g.feedback.sample;
    assert.deepEqual(positive,[]);
    assert.deepEqual(negative.map(row=>row.id),[g.index+'.0']);
    assert.deepEqual(g.elites,[]);
  }
  assert.equal(calls.filter(c=>c.startsWith('feedback:')).length,0);
});

test('ordinary retained parents require a shared mode and seeded crossover is repeatable',()=>{
  const c=config();c.rules.children=6;delete c.evaluationMode;
  const p=(id:string,evaluationMode:'time_series'|'cross_sectional')=>({id,revisions:[{evaluationMode,
    revisionId:id,libraryId:id,stage:'generation',name:id,hypothesis:'h',formula:'f',code:id,inputs:{}}]});
  const a=p('a','time_series'),b=p('b','cross_sectional'),d=p('d','time_series');
  const plan=generationPlan(c,1,[a,b]);
  assert.ok(plan.every(item=>item.operation==='mutation'));
  assert.ok(plan.some(item=>item.parentFallback));
  assert.deepEqual(plan.map(item=>item.inheritedMode),Array.from({length:3},()=>['time_series','cross_sectional']).flat());
  const first=generationPlan(c,1,[a,b,d]);
  const crossover=first.filter(item=>item.operation.startsWith('crossover'));
  assert.ok(crossover.length);
  assert.ok(crossover.every(item=>item.inheritedMode==='time_series'&&item.ancestors.length===2));
  assert.deepEqual(first,generationPlan(c,1,[a,b,d]));
  c.direction='';
  const open=generationPlan(c,1,[a]);
  assert.deepEqual(open.map(b=>b.operation),['mutation','inject','inject','mutation','inject','inject']);
  assert.ok(open.filter(b=>b.operation==='inject').every(b=>!b.ancestors.length));
  assert.ok(generationPlan(c,1,[],[a]).every(b=>b.operation==='mutation'));
});

test('candidate and logical model budgets cap concurrent dispatch without recounting provider retries',async t=>{
  const app=await workflow(t);
  const c=config();Object.assign(c.rules,{initial:8,maxCandidates:2,maxModelCalls:4,generations:3});
  await app.wait(await app.start(c));
  const run=await app.read();
  assert.equal(run.candidateSubmissions,2);
  assert.equal(run.modelSubmissions,4);
  assert.equal(run.stopReason,'MODEL_BUDGET_EXHAUSTED');
  assert.equal(run.generations.length,1);
  assert.equal(run.status,'completed');
});

test('candidate format repair cannot spend the last shortlisted promotion request',async t=>{
  const calls:string[]=[];
  const app=await workflow(t,{},async(...args)=>{
    calls.push(args[2]);
    if(args[2]==='0.1:generation')return 'malformed';
    return success(...args);
  });
  const c=config();
  Object.assign(c.rules,{initial:2,parallel:1,maxModelCalls:8});
  await app.wait(await app.start(c));
  const run=await app.read();
  assert.equal(run.modelSubmissions,8);
  assert.equal(run.stopReason,'MODEL_BUDGET_EXHAUSTED');
  assert.equal(run.generations[0].rows[1].failure,'MODEL_BUDGET_EXHAUSTED');
  assert.equal(run.generations[0].rows[0].promotion?.status,'confirmed');
  assert.equal(calls.at(-1),'0.0:promotion');
  assert.deepEqual(run.generations[0].elites,['0.0']);
});

test('an unscored candidate frees its promotion budget for a sibling repair',async t=>{
  const app=await workflow(t,{score:async code=>code==='0.0'?{failure:'INSUFFICIENT_SIGNAL_COVERAGE'}:{scores:scores()}},
    async(...args)=>args[2]==='0.1:generation'?'malformed':success(...args));
  const c=config();
  Object.assign(c.rules,{initial:2,parallel:1,maxModelCalls:9});
  await app.wait(await app.start(c));
  const run=await app.read(),[first,second]=run.generations[0].rows;
  assert.equal(first.failure,'INSUFFICIENT_SIGNAL_COVERAGE');
  assert.equal(second.promotion?.status,'confirmed');
  assert.equal(run.modelSubmissions,9);
});

test('restarts preserve complete siblings and refill candidate slots at the current limit',async t=>{
  const starts:string[]=[];
  let restarted=false;
  const app=await workflow(t,{score:async(code,c,signal)=>{
    if(c.benchmarkPhase==='discovery'){
      starts.push(code);
      if(!restarted&&code!=='0.0')await delay(30_000,undefined,{signal});
    }
    return {scores:scores()};
  }});
  const c=config();Object.assign(c.rules,{initial:5,parallel:2});
  const task=await app.start(c);
  await until(()=>starts.length===3);
  await app.root.commit(tx=>setRunParallel(tx,'test',null),ctx);
  restarted=true;
  await app.restart();
  await app.wait(task);
  assert.equal(starts.filter(id=>id==='0.0').length,1);
  const run=await app.read();
  assert.equal(run.parallelOverride,null);
  assert.equal(run.candidateSubmissions,5);
  assert.deepEqual(run.generations[0].rows.map(r=>r.id),Array.from({length:5},(_,n)=>'0.'+n));
  assert.equal(run.modelSubmissions,18);
});

test('exploration respects available fields, prescribed questions and parent formulas',()=>{
  const c=config();
  c.direction='';c.featureColumns=['price','size'];c.rules.initial=24;
  const priceOnly=generationPlan(c,0,[]);
  assert.ok(priceOnly.every(({role})=>!['BarShape','RangeVol','OrderImbalance','Herding'].includes(role.name)));
  const first=priceOnly[0];
  assert.match(first.mode,/simplest continuous measure/);
  assert.equal(new Set(priceOnly.slice(0,8).map(b=>b.mode)).size,8);
  const reseed=generationPlan(c,1,[]);
  assert.notDeepEqual(reseed.map(b=>b.role.name),priceOnly.map(b=>b.role.name));
  assert.equal(new Set(reseed.slice(0,8).map(b=>b.mode)).size,8);
  const repeats=priceOnly.filter(b=>b.role.name===first.role.name);
  assert.ok(repeats.length>=2);
  assert.equal(new Set(repeats.map(b=>b.mode)).size,repeats.length);
  c.direction='Test price reversal.';
  const prescribed=generationPlan(c,0,[]);
  assert.deepEqual([...new Set(prescribed.map(b=>b.role.name))],['Research question']);
  assert.ok(prescribed.every(b=>b.mode!==first.mode));
  const [derived]=generationPlan(c,0,[{id:'p',revisions:[{name:'base',formula:'price / lag(price, 5)',code:'p',
    evaluationMode:'time_series',inputs:{fields:['price']},stage:'generation',hypothesis:'Reversal.'}]}]);
  assert.match(derived.role.guide,/price \/ lag\(price, 5\)/);
  assert.equal(derived.role.name,'Parent 1');
});

test('partial evaluation failures retain scores, record their cause, and never appear as positive examples',async t=>{
  const app=await workflow(t,{score:async code=>{if(code==='0.0')throw Error('EVALUATOR_RESOURCE');return {scores:scores()};}});
  const c=config();c.rules.initial=2;
  const result=await app.wait(await app.start(c));
  assert.equal(result.status,'completed');
  const [generation]=(await app.read()).generations;
  assert.deepEqual(generation.failures,{EVALUATOR_RESOURCE:1});
  assert.deepEqual(generation.feedback.sample.positive.map(row=>row.id),['0.1']);
  assert.deepEqual(generation.feedback.sample.unscored.map(row=>row.id),['0.0']);
  assert.deepEqual(generation.elites,['0.1']);
});

test('a confirmation worker outage preserves discovery measurements and cannot become a successful run',async t=>{
  const app=await workflow(t,{score:async(_code,c)=>{
    if(c.benchmarkPhase==='confirmation')throw Error('QUANT_WORKER_FAILED');
    return {scores:scores()};
  }});
  const result=await app.wait(await app.start());
  assert.equal(result.status,'failed');
  const run=await app.read();
  assert.equal(run.status,'failed');
  assert.equal(run.error,'QUANT_WORKER_FAILED');
  assert.equal(run.generations[0].firstFailure?.stage,'confirmation');
  assert.deepEqual(run.generations[0].rows[0].scores,scores());
  assert.equal(run.generations[0].rows[0].confirmation?.status,'unconfirmed');
  assert.deepEqual(run.generations[0].elites,[]);
});

test('a partial Lead retry fills only missing hypotheses, then the candidate cap stops further generations',async t=>{
  const planned:string[][]=[];
  const app=await workflow(t,{},async(...args)=>{
    if(args[4]==='lead'){
      const {briefs}=JSON.parse(await success(...args));
      const names=briefs.map(({branchId})=>branchId);
      planned.push(names);
      if(planned.length===1){
        briefs.splice(1,1);
        briefs[1].componentBranchIds=[names[0]];
      }
      return JSON.stringify({briefs});
    }
    return success(...args);
  });
  const c=config('test',{direction:''});
  Object.assign(c.rules,{initial:10,maxCandidates:3,generations:5});
  await app.wait(await app.start(c));
  const run=await app.read();
  assert.equal(planned.length,2);
  assert.equal(planned[0].length,3);
  assert.deepEqual(planned[1],[planned[0][1]]);
  const blend=run.generations[0].rows.find(row=>row.id===planned[0][2])!;
  assert.deepEqual(blend.componentBranchIds,[planned[0][0]]);
  assert.deepEqual(blend.parents,[]);
  assert.equal(run.generations.length,1);
  assert.equal(run.candidateSubmissions,3);
  assert.equal(run.stopReason,'CANDIDATE_BUDGET_EXHAUSTED');
  assert.equal(run.generations[0].exploratory,false);
});

test('a newly available parent gets its own Lead brief without rerunning public discovery',async t=>{
  const planned:string[][]=[],search:boolean[]=[],calls:string[]=[];
  const app=await workflow(t,{},async(...args)=>{
    const [api,,id,prompt,role,target]=args;
    calls.push(id);
    const reply=JSON.parse(await success(...args));
    if(role==='lead'){
      planned.push(reply.briefs.map(b=>b.branchId));
      search.push(!!target!.publicSearch);
      assert.equal(prompt.includes('search_public_research'),!!target!.publicSearch);
      for(const b of reply.briefs)b.hypothesis=id;
      if(planned.length===1)await api.transaction(async tx=>{
        (await editRun(tx,'test')).factorLibrary={selected:[{id:'parent',libraryId:'source',name:'Level',canDerive:true,
          formula:'price',hypothesis:'Level',code:'level',evaluationMode:'time_series',inputs:{},
          provenance:[{kind:'run',location:'older',endExclusiveNs:'50'}],reason:'Matched'}],skipped:[]};
      });
    }
    return JSON.stringify(reply);
  });
  await app.wait(await app.start(config('test',{webResearch:true})));
  const run=await app.read();
  assert.deepEqual(planned,[['0.0'],['0.1']]);
  assert.deepEqual(search,[true,false]);
  assert.deepEqual(run.generations[0].rows.map(r=>r.brief),['lead:0','lead:0:additional']);
  assert.equal(run.modelSubmissions,calls.length);
});

test('distinct data selections do not report each other as previous identical holdouts',async t=>{
  const app=await workflow(t,{prepare:async c=>({...prepared,provenance:{runtime:'1',nautilus:'test',order:'fixture',
    dataClass:'fixture',timezone:'UTC',queryDigest:c.id==='other'?'b':'a'}})});
  for(const key of ['one','other','two'])await app.wait(await app.start(config(key)));
  assert.deepEqual((await app.read('other')).exposure?.priorRuns,[]);
  assert.deepEqual((await app.read('two')).exposure?.priorRuns,['one']);
});

test('candidate tasks get the prepared schema while the full private query stays with the run',async t=>{
  const app=await workflow(t,{score:async(_code,c)=>{
    if(c.benchmarkPhase==='discovery'){
      assert.ok(!('catalog' in c));
      assert.ok(!('factorSources' in c));
      assert.ok(!('profiles' in c));
      assert.ok(!JSON.stringify(c).includes('/private/'));
      assert.deepEqual(c.featureColumns,prepared.columns);
    }
    return {scores:scores()};
  }});
  const c=config('test',{catalog:'/private/catalog',data:{data_cls:'Price',files:['/private/partition']}});
  await app.wait(await app.start(c));
  assert.deepEqual((await app.read()).generations[0].elites,['0.0']);
  assert.deepEqual((await app.read()).input.data.files,['/private/partition']);
});

test('resource denial records byte counts in the failed candidate without starting a score',async t=>{
  const {ScoreResources}=await import('../src/score-resources.ts');
  const resources=new ScoreResources(()=>({cpus:1,memory:40,hardLimit:50}));
  const app=await workflow(t,{score:async(_code,_c,signal)=>resources.run(100,signal,async()=>assert.fail('oversize'))});
  const result=await app.wait(await app.start());
  assert.equal(result.status,'failed');
  const [generation]=(await app.read()).generations;
  assert.deepEqual(generation.rows[0].coverage,{requiredBytes:100,availableBytes:36,hardLimitBytes:50,memoryUnknown:false});
});

test('small open searches cover distinct data sources before repeating a family',()=>{
  for(const seed of [0,1,13,2048,-11]){
    const c=config('open',{seed,direction:'',evaluationMode:'cross_sectional',decisionLabelRows:50,
      featureColumns:['open','high','low','close','volume','bid_size','ask_size']});
    c.rules.initial=5;
    const roles=generationPlan(c,0,[],[],[],false,5).map(b=>b.role.name);
    assert.ok(roles.includes('Herding')&&roles.includes('OrderImbalance'));
    assert.ok(roles.some(name=>['VolumeStructure','Liquidity','PriceVolumeCoherence'].includes(name)));
    assert.ok(roles.some(name=>['BarShape','RangeVol'].includes(name)));
  }
});

test('one open seed can combine independently measured mechanisms without choosing by score',()=>{
  const c=config('open',{direction:'',evaluationMode:'cross_sectional'});
  c.rules.initial=4;
  const control={mode:'cross_sectional' as const,id:'a',formula:'x',rawIC:-.1,rawRankIC:-.2};
  c.discoveryControls=[control,{...control,id:'b',formula:'y'}];
  const plan=generationPlan(c,0,[]);
  assert.equal(plan[1].role.name,'Composite');
  assert.match(plan[1].mode,/a and b from discoveryControls/);
  assert.equal(plan.filter(b=>b.mode.includes('complementarity')).length,1);
  control.rawRankIC=.8;
  assert.deepEqual(generationPlan(c,0,[]),plan);
  c.discoveryControls.pop();
  assert.ok(generationPlan(c,0,[]).every(b=>!b.mode.includes('complementarity')));
});
