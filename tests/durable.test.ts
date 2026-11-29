import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {Harness,createRegistry} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createModels} from '@earendil-works/pi-ai/models';
import {createCogAlpha,Runs,Resume,setModelSpeed} from '../src/extension.ts';
import {minute,paper,roles} from '../src/method.ts';

async function openHarness(dir:string,extension:ReturnType<typeof createCogAlpha>['extension']){
  const registry=createRegistry();registry.install(extension);
  return Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{models:createModels(),registry},ctx);
}

test('Pi starts the entire seed and injected generations by default and keeps plan order',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-full-generation-'));
  const rules={...minute,initial:10,parents:1,children:9,inject:3,injectEvery:1,generations:1};
  const planned=[rules.initial,rules.children+rules.inject].map((size,g)=>
    Array.from({length:size},(_,i)=>`${g}.${i}`));
  const gates=new Map(planned.flat().map(id=>[id,Promise.withResolvers<void>()]));
  const scoring=new Set<string>();
  const interrupted=planned[0].at(-1)!;
  const failed=planned[1].at(-1)!;
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const {extension,Run}=createCogAlpha(workers,{
    keys:['quality'],contract:'Return a factor.',
    prepare:async()=>({rows:30,labelRows:20,columns:['price']}),
    score:async(code,_config,signal)=>{
      scoring.add(code);
      if(code===interrupted)await delay(30_000,undefined,{signal});
      else await gates.get(code)!.promise;
      return code===failed?{failure:'INSUFFICIENT_INPUT_COVERAGE'}:{scores:{quality:Number(code.split('.')[1])}};
    }
  },async(_api,_ctx,id)=>{
    const [candidate,stage,action]=id.split(':');
    if(candidate==='feedback')return '{"summary":"Scoring finished"}';
    if(stage==='guidance')return '{"guidance":"Rank by price."}';
    if(action==='code_quality'||action==='judge')return '{"pass":true,"reason":"Valid"}';
    return JSON.stringify({name:candidate,hypothesis:'Price rank',formula:'price',code:candidate});
  });
  const h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx), id='full-generation';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[]};
      return tx.createTask(Run,{id,seed:1,rules},{ownership:{kind:'conversation'}});
    },ctx);
    const snapshot=async()=>(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    h.resume();
    for(const ids of planned){
      // Every driver call stays in flight until the test aborts or releases it.
      await t.waitFor(()=>assert.deepEqual(new Set(ids.filter(id=>scoring.has(id))),new Set(ids)),{timeout:5_000,interval:10});
      const progress=(await snapshot()).progress;
      assert.equal(progress.total,ids.length);
      assert.equal(progress.completed,0);
      assert.deepEqual(new Set(Object.keys(progress.active)),new Set(ids));
      const last=ids.at(-1)!;
      if(last===interrupted){
        const tasks=await h.commit(tx=>tx.scanTasks({kind:'alphazonai.candidate'},ids.length),ctx);
        const child=tasks.items.find(task=>task.input.id===last)!;
        await h.abortTask(child.id,ctx);
      }else gates.get(last)!.resolve();
      await t.waitFor(async()=>assert.equal((await snapshot()).progress.completed,1),{timeout:5_000,interval:10});
      assert.ok(!(last in (await snapshot()).progress.active));
      for(const id of ids)gates.get(id)!.resolve();
    }
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(5_000),ctx));
    const run=await snapshot();
    assert.equal(run.status,'completed');
    assert.deepEqual(run.generations.map(g=>g.rows.map(row=>row.id)),planned);
    const interruptedRow=run.generations[0].rows.at(-1);
    assert.equal(interruptedRow.failure,'CANDIDATE_INTERRUPTED');
    assert.ok(Number.isFinite(interruptedRow.timingsMs.factorScoring));
    const offspring=run.generations[1].rows;
    assert.deepEqual(offspring.filter(row=>row.operation==='inject').map(row=>row.id),planned[1].slice(rules.children));
    assert.deepEqual(offspring.filter(row=>row.failure).map(row=>[row.id,row.failure]),[[failed,'INSUFFICIENT_INPUT_COVERAGE']]);
  }finally{
    for(const gate of gates.values())gate.resolve();
    await h.close(ctx);await rm(dir,{recursive:true,force:true});
  }
});

test('Pi refills a free candidate slot and resumes the same generation in plan order',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-pi-'));
  const counts=new Map<string,number>();
  const finishSecond=Promise.withResolvers<void>();
  let holdScores=true;
  const prompts:string[]=[];
  const released:string[]=[];
  const direction='Compare volume persistence with price reversals; never use BTC as a market proxy.';
  const infeasible={failure:'INSUFFICIENT_INPUT_COVERAGE',detail:'No series supplies 40 observations.',
    coverage:{scoringRows:20,inputUnavailable:20,eligibleRows:0,abstained:0,outputMissing:0,scoredRows:0,missing:1}};
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const {extension,Run}=createCogAlpha(workers,{
    keys:['quality'],contract:'Text quality',
    prepare:async()=>({rows:30,instruments:6,columns:['price','size'],targetField:'price',labelRows:20,decisionLabelRows:20}),
    release:async id=>{released.push(id);},
    score:async (code,c,signal,evaluationMode)=>{
      assert.equal(evaluationMode,code==='0.1'?'time_series':'cross_sectional');
      counts.set(code,(counts.get(code)||0)+1);
      if(holdScores){
        if(code==='0.1')await finishSecond.promise;
        else await delay(30_000,undefined,{signal});
      }
      return code==='0.1'?infeasible:{scores:{quality:code==='0.0'?0.1:0.9}};
    }
  },async (_r,_c,id,text)=>{
    prompts.push(text);
    if(id.includes('feedback:'))return '{"summary":"Recorded outcomes"}';
    if(id.includes('guidance'))return '{"guidance":"Improve evidence selection."}';
    if(id.startsWith('0.3:final:judge:'))return '{"pass":false,"reason":"The formula contradicts the hypothesis"}';
    if(id.includes('code_quality:')||id.includes('judge:'))return '{"pass":true,"reason":"Valid text"}';
    const code=id.split(':')[0];
    return JSON.stringify({name:id,hypothesis:'Evidence ranking',formula:'example',code,evaluationMode:code==='0.1'?'time_series':'cross_sectional'});
  });
  let h=await openHarness(dir,extension);
  try {
    const root=await h.root(ctx);
    const id='run',rules={...paper,initial:4,children:3,generations:0,parallel:2,repairs:1};
    const task=await root.commit(async tx=>{
      const doc=await tx.doc(Runs,root.id);
      doc.runs[id]={id,status:'queued',generations:[],current:0,limit:0,pause:true};
      return tx.createTask(Run,{id,seed:1,rules,direction,horizon:5,decisionIntervalSeconds:10,maxQuoteAgeSeconds:2,data:{data_cls:'nautilus_trader.model.data:TradeTick'}},{ownership:{kind:'conversation'}});
    },ctx);
    const wait=async (p:(r:any)=>boolean,reason='Run did not reach the expected state')=>{
      for(let i=0;i<260;i++){
        const r=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
        if(p(r))return r;
        await delay(10);
      }
      const {status,progress}=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
      assert.fail(reason+' · '+JSON.stringify({status,progress}));
    };
    const candidates=async()=>(await h.commit(tx=>tx.scanTasks({kind:'alphazonai.candidate'},10),ctx)).items;
    h.resume();
    await wait(r=>r.status==='paused');
    assert.deepEqual(released,[]);
    await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id].pause=false;
      await tx.signal(task,Resume,'generation:0',{action:'resume'});
    },ctx);
    h.resume();
    await wait(()=>counts.has('0.0')&&counts.has('0.1'));
    assert.deepEqual((await candidates()).map(t=>t.input.id),['0.0','0.1']);
    const waitingSince=Date.now();
    await delay(20);
    const heldMs=Date.now()-waitingSince;
    finishSecond.resolve();
    const running=await wait(r=>r.progress?.completed===1&&counts.has('0.2'),'The third candidate must start and the second must count while the first is held');
    assert.deepEqual((await candidates()).map(t=>t.input.id),['0.0','0.1','0.2']);
    assert.deepEqual(Object.keys(running.progress.active).sort(),['0.0','0.2']);
    assert.equal(running.progress.active['0.0'].stage,'factorScoring');
    await h.close(ctx);
    holdScores=false;
    h=await openHarness(dir,extension);h.resume();
    const run=await wait(r=>r.status==='completed');
    assert.equal(run.generations.length,1);
    const planned=['0.0','0.1','0.2','0.3'];
    const tasks=await candidates();
    assert.deepEqual(tasks.map(t=>t.input.id),planned);
    for(const {startedAt} of tasks){
      const concurrent=tasks.filter(t=>t.startedAt! <= startedAt! && t.endedAt! > startedAt!);
      assert.ok(concurrent.length<=2,'More than two candidates ran concurrently');
    }
    const rows=run.generations[0].rows;
    assert.deepEqual(rows.map(row=>row.id),planned);
    assert.equal(counts.get('0.1'),1);
    assert.deepEqual(Object.keys(rows[1].timingsMs).sort(),['factorScoring','generation','queue','reviewRepair']);
    assert.ok(Object.values(rows[1].timingsMs).every(ms=>Number.isFinite(ms)&&ms>=0));
    assert.ok(rows[1].timingsMs.factorScoring>=heldMs);
    assert.ok(rows[2].timingsMs.queue>=heldMs);
    assert.equal(rows[3].timingsMs.factorScoring,undefined);
    assert.equal(rows[1].failure,infeasible.failure);
    assert.equal(rows[1].detail,infeasible.detail);
    assert.deepEqual(rows[1].coverage,infeasible.coverage);
    const {sample}=run.generations[0].feedback;
    assert.ok(sample.unscored.some(row=>row.id==='0.1'));
    assert.ok(sample.negative.every(row=>row.id!=='0.1'));
    assert.equal(rows[1].revisions.length,1);
    assert.equal(rows[2].revisions.at(-1).evaluationMode,'cross_sectional');
    assert.equal(rows[3].failure,'LOGIC');
    assert.match(rows[3].detail,/same failure persisted/);
    assert.equal(rows[3].revisions.length,2);
    assert.equal(counts.has('0.3'),false);
    assert.deepEqual(run.generations[0].elites,['0.2']);
    assert.deepEqual(released,[id]);
    assert.ok(prompts.length>=5);
    for(const p of prompts){
      assert.ok(p.includes(direction));
      assert.ok(p.includes('"predictionHorizonMinutes":5'));
      assert.ok(p.includes('"data_cls":"nautilus_trader.model.data:TradeTick"'));
      assert.ok(p.includes('"featureColumns":["price","size"]'));
      assert.ok(p.includes('"targetField":"price"'));
      assert.ok(p.includes('"instruments":6'));
      assert.ok(p.includes('"decisionIntervalSeconds":10'));
      assert.ok(p.includes('"maxQuoteAgeSeconds":2'));
      assert.ok(p.includes('"decisionLabelRows":20'));
    }
  } finally{
    finishSecond.resolve();
    await h.close(ctx);await rm(dir,{recursive:true,force:true});
  }
});

test('code defects stay with the same candidate through repairs and a Pi restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-repair-'));
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const codes=[
    'def factor(df) return df.price',
    'def factor(df): return df.unknown',
    'def factor(df): return df.price.reset_index(drop=True)',
    'def factor(df): return -df.price',
    'def factor(df): return df.price'
  ];
  const reasons=['SyntaxError on line 1, missing colon','unknown is absent from the feature columns'];
  const detail='The returned RangeIndex differs from the input MultiIndex (ts, instrument).';
  const logicReason='Negating price reverses the direction specified by the formula.';
  const hypothesis='The latest price ranks instruments by observed price level.';
  const inputs={fields:['price'],minHistory:5};
  const draft=(code:string,relax=false)=>JSON.stringify({name:'Price level',hypothesis:relax?'Different effect':hypothesis,
    formula:relax?'0':'price',inputs:relax?{minHistory:1}:inputs,code,evaluationMode:'cross_sectional'});
  const prompts=new Map<string,string>();
  const scored:string[]=[];
  const repairing=Promise.withResolvers<void>();
  let interruptRepair=true;
  const {extension,Run}=createCogAlpha(workers,{
    keys:['quality'],contract:'Return a factor aligned to the input index.',
    prepare:async()=>({rows:30,instruments:6,columns:['price'],labelRows:0,decisionLabelRows:20}),
    score:async(code,_config,_signal,mode,requirements)=>{
      assert.equal(mode,'cross_sectional');
      assert.deepEqual(requirements,inputs);
      scored.push(code);
      return code===codes[2]?{failure:'OUTPUT_ALIGNMENT',detail}:{scores:{quality:0.9}};
    }
  },async(api,_ctx,id,prompt)=>{
    prompts.set(id,prompt);
    if(id.endsWith(':guidance'))return '{"guidance":"Rank observed prices"}';
    if(id.endsWith(':generation'))return draft(codes[0]);
    if(id.startsWith('feedback:'))return '{"summary":"Price level evaluated"}';
    const attempt=Number(id.split(':').at(-1));
    if(id.includes(':code_quality:'))return JSON.stringify({pass:attempt>=reasons.length,reason:reasons[attempt]??'OK'});
    if(id.includes(':judge:'))return JSON.stringify({pass:attempt!==3,reason:attempt===3?logicReason:'Formula matches code'});
    if(id.includes(':runtime_repair:')&&interruptRepair){
      repairing.resolve();
      await delay(30_000,undefined,{signal:api.signal});
    }
    assert.ok(codes[attempt+1],`Unexpected repair ${id}`);
    return draft(codes[attempt+1],!id.includes(':logic_improvement:'));
  });
  let h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs.repair={id:'repair',status:'queued',generations:[],current:0,limit:0};
      return tx.createTask(Run,{id:'repair',seed:1,decisionIntervalSeconds:10,maxQuoteAgeSeconds:2,
        rules:{...paper,initial:1,generations:0,repairs:3}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const waitCtx=withAbortSignal(AbortSignal.timeout(10_000),ctx);
    await Promise.race([repairing.promise,h.waitForTask(task,waitCtx).then(()=>assert.fail('Run settled before requesting the evaluator repair'))]);
    const pending=(await h.snapshot(Runs,root.id,ctx))!.runs.repair;
    assert.equal(pending.progress.completed,0);
    assert.equal(pending.progress.total,1);
    assert.equal(pending.progress.active['0.0'].stage,'reviewRepair');
    assert.equal(pending.generations.length,0);
    await h.close(ctx);
    interruptRepair=false;
    h=await openHarness(dir,extension);h.resume();
    await h.waitForTask(task,waitCtx);
    const run=(await h.snapshot(Runs,root.id,ctx))!.runs.repair;
    assert.equal(run.status,'completed');
    const rows=run.generations[0].rows;
    assert.deepEqual(rows.map(row=>row.id),['0.0']);
    const [row]=rows;
    assert.equal(row.failure,undefined);
    assert.deepEqual(row.scores,{quality:0.9});
    assert.deepEqual(row.revisions.map(r=>r.code),codes);
    assert.ok(row.revisions.every(r=>r.evaluationMode==='cross_sectional'));
    assert.ok(row.revisions.every(r=>r.hypothesis===hypothesis&&r.formula==='price'));
    assert.deepEqual(scored,[codes[2],codes[4]]);
    assert.ok(row.reviews.some(r=>r.pass===false&&r.reason.includes(detail)));
    for(const [attempt,reason] of [...reasons,detail].entries()){
      const stage=attempt<reasons.length?'code_repair':'runtime_repair';
      const prompt=prompts.get(`0.0:final:${stage}:${attempt}`)!;
      assert.ok(prompt.includes(reason),prompt);
      assert.ok(prompt.includes(codes[attempt]),prompt);
      assert.ok(prompt.includes(hypothesis),prompt);
    }
    for(const [attempt,code] of codes.entries()){
      assert.ok(prompts.get(`0.0:final:code_quality:${attempt}`)?.includes(code));
    }
    assert.ok(prompts.get('0.0:final:logic_improvement:3')?.includes(logicReason));
    assert.ok(prompts.get('0.0:final:judge:4')?.includes(codes[4]));
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('coverage repairs survive restart, stop on negligible progress, and respect the repair budget',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-coverage-'));
  const counts:Record<string,number[]>={'0.0':[900,895],'0.1':[900,500,0],'0.2':[900,800,600],'0.3':[200,201]};
  const rescoring=Promise.withResolvers<void>();
  let interrupt=true;
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Return an aligned factor.',
    prepare:async()=>({rows:1000,labelRows:1000,columns:['price']}),
    score:async(code,_config,signal)=>{
      const [id,attempt]=code.split(':');
      if(code==='0.0:1'&&interrupt){
        rescoring.resolve();
        await delay(30_000,undefined,{signal});
      }
      const outputMissing=counts[id][Number(attempt)];
      assert.ok(Number.isFinite(outputMissing),`Unexpected scoring attempt ${code}`);
      const coverage={scoringRows:1000,inputUnavailable:0,eligibleRows:1000,abstained:0,scoredRows:1000-outputMissing,
        outputMissing,missing:outputMissing/1000};
      return outputMissing?{failure:'MISSING_VALUES',detail:`${outputMissing} eligible rows lack a score.`,coverage}:
        {scores:{quality:0.9},coverage};
    }
  },async(_api,_ctx,id)=>{
    const [candidate,stage,action,attempt]=id.split(':');
    if(candidate==='feedback')return '{"summary":"Recorded outcomes"}';
    if(stage==='guidance')return '{"guidance":"Score the price."}';
    if(action==='code_quality'||action==='judge')return '{"pass":true,"reason":"Valid"}';
    return JSON.stringify({name:candidate,hypothesis:'Price predicts returns.',formula:'price',
      code:`${candidate}:${stage==='generation'?0:Number(attempt)+1}`,evaluationMode:'time_series'});
  });
  let h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs.coverage={id:'coverage',status:'queued',generations:[]};
      return tx.createTask(Run,{id:'coverage',seed:1,decisionIntervalSeconds:10,evaluationMode:'time_series',
        rules:{...paper,initial:4,parallel:1,generations:0,repairs:2}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const waitCtx=withAbortSignal(AbortSignal.timeout(10_000),ctx);
    await Promise.race([rescoring.promise,h.waitForTask(task,waitCtx).then(()=>assert.fail('Expected a coverage repair'))]);
    await h.close(ctx);
    interrupt=false;
    h=await openHarness(dir,extension);h.resume();
    await h.waitForTask(task,waitCtx);
    const [stalled,fixed,exhausted,unsupported]=(await h.snapshot(Runs,root.id,ctx))!.runs.coverage.generations[0].rows;
    assert.equal(stalled.failure,'MISSING_VALUES');
    assert.equal(stalled.revisions.length,2);
    assert.match(stalled.detail,/895 eligible rows.*10%/);
    assert.equal(stalled.coverage.outputMissing,895);
    assert.deepEqual(fixed.scores,{quality:0.9});
    assert.equal(fixed.revisions.length,3);
    assert.equal(fixed.coverage.scoredRows,1000);
    assert.equal(exhausted.failure,'MISSING_VALUES');
    assert.match(exhausted.detail,/600 eligible rows.*repair limit \(2\)/);
    assert.equal(exhausted.revisions.length,3);
    assert.equal(unsupported.failure,'MISSING_VALUES');
    assert.equal(unsupported.revisions.length,2);
    assert.match(unsupported.detail,/201 eligible rows.*supported sample/);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('Pi native conversations return generation, review, and repair responses',async()=>{
  const {openaiProvider}=await import('@earendil-works/pi-ai/providers/openai');
  const {createAssistantMessageEventStream}=await import('@earendil-works/pi-ai');
  const provider=openaiProvider();
  const model=provider.getModels().find(x=>x.id==='gpt-5.4')!;
  const seen:string[]=[], speed:unknown[]=[], histories:string[][]=[];
  const isGuidance=(prompt:string)=>prompt.includes('{"guidance":"..."}');
  const isReview=(prompt:string)=>prompt.includes('"pass" (boolean)')&&prompt.includes('"reason" (string)');
  const isRepair=(prompt:string)=>prompt.includes('\n{"candidate":');
  let repairCalls=0;
  const stream=(m:any,transcript:any,opts:any)=>{
    const users=transcript.messages.filter((x:any)=>x.role==='user').map((x:any)=>
      typeof x.content==='string'?x.content:x.content.map((part:any)=>part.text).join(''));
    const prompt=users.at(-1);
    histories.push(users);
    seen.push(prompt);
    const plan=prompt.split('\n').find(line=>line.startsWith('{"lenses":'));
    const branch=prompt.match(/\nBranch (\d+\.\d+) · /)?.[1];
    const code=prompt.includes('Restore the last observation')?'aligned-code':isRepair(prompt)?'actual-code':'incomplete-code';
    const text=plan?JSON.stringify({briefs:Object.fromEntries(JSON.parse(plan).lenses.map((r:any)=>[r.name,'Examine '+r.name]))}):
      isRepair(prompt)&&(++repairCalls===1||prompt.includes('"researchDirection":"malformed repairs"'))?'{"code":"actual-code"}':
      isGuidance(prompt)?'{"guidance":"Independent signals."}':
      isReview(prompt)&&prompt.includes('"code":"incomplete-code')?'{"pass":false,"reason":"The generated function is missing its body."}':
      isReview(prompt)?'{"pass":true,"reason":"Evidence reviewed"}':
      prompt.includes('{"summary":"..."}')?'{"summary":"Validation complete"}':
      JSON.stringify({name:'Candidate',hypothesis:'Effect',formula:'x',code:code+(branch?':'+branch:''),
        ...(prompt.includes('"researchDirection":"conflict"')?{evaluationMode:'cross_sectional'}:{})});
    const r={role:'assistant',content:[{type:'text',text}],api:m.api,provider:m.provider,model:m.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};
    const channel=createAssistantMessageEventStream();
    void (async()=>{
      try{
        const transformed=await opts?.onPayload?.({model:m.id},m);
        speed.push(transformed?.service_tier);
        channel.push({type:'done',reason:'stop',message:r});
      }catch(e){channel.push({type:'error',reason:'error',error:{...r,stopReason:'error',errorMessage:String(e)}});}
    })();
    return channel;
  };
  const models=createModels();
  models.setProvider({...provider,auth:{apiKey:{name:'Test transport',resolve:async()=>({auth:{apiKey:'test-transport'},source:'test'})}},stream,streamSimple:stream});
  const dir=await mkdtemp(join(tmpdir(),'az-role-'));
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const scoredModes:(string|undefined)[]=[];
  const scoreStarted=Promise.withResolvers<void>();
  let interruptScore=true;
  const {extension,Run}=createCogAlpha(workers,{keys:['quality'],contract:'JSON-backed candidate',
    prepare:async()=>({rows:20,instruments:1,columns:['price'],labelRows:20,decisionLabelRows:0}),
    score:async(code,c,signal,mode)=>{
      scoredModes.push(mode);
      if(code==='actual-code:0.0'){
        if(interruptScore){scoreStarted.resolve();await delay(30_000,undefined,{signal});}
        return {failure:'OUTPUT_ALIGNMENT',detail:'Restore the last observation.'};
      }
      return {scores:{quality:c.id==='swarm'?Number(code.at(-1))+0.1:Number(code==='actual-code')}};
    }});
  const registry=createRegistry();registry.install(extension);
  const open=async()=>Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{models,registry,onReport:r=>console.error(r)},ctx);
  let h=await open();
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const exercise=async(id:string,config:Record<string,unknown>={},restartAt?:Promise<void>)=>{
      const task=await root.commit(async tx=>{
        (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[],current:0,limit:0};
        await setModelSpeed(tx,root.id,'priority');
        return tx.createTask(Run,{id,seed:1,rules:{...paper,initial:1,generations:0},...config},{ownership:{kind:'conversation'}});
      },ctx);
      h.resume();
      const waitCtx=withAbortSignal(AbortSignal.timeout(10_000),ctx);
      if(restartAt){
        await Promise.race([restartAt,h.waitForTask(task,waitCtx).then(()=>assert.fail('Expected a scoring checkpoint'))]);
        await h.close(ctx);
        interruptScore=false;
        h=await open();h.resume();
      }
      const settled=await h.waitForTask(task,waitCtx);
      assert.equal(settled.state.outcome.status,'completed');
      return (await h.snapshot(Runs,root.id,ctx))!.runs[id];
    };
    const run=await exercise('native');
    assert.deepEqual(run.generations[0].rows[0].scores,{quality:1},JSON.stringify({row:run.generations[0].rows[0],seen}));
    const repairs=seen.filter(isRepair);
    assert.equal(repairs.length,2);
    for(const prompt of repairs){
      assert.ok(prompt.includes('The generated function is missing its body.'));
      assert.ok(prompt.includes('incomplete-code'));
    }
    assert.ok(repairs[1].includes('required field'));
    assert.equal(run.generations[0].rows[0].revisions.length,2);
    assert.equal(seen.length,8);
    assert.deepEqual(speed,Array(8).fill('priority'));
    const clock={decisionIntervalSeconds:60,maxQuoteAgeSeconds:60};
    const series=await exercise('single',{...clock,evaluationMode:'time_series'});
    assert.deepEqual(series.generations[0].rows[0].revisions.map(r=>r.evaluationMode),['time_series','time_series']);
    const conflict=await exercise('mismatch',{...clock,evaluationMode:'time_series',direction:'conflict'});
    assert.equal(conflict.generations[0].rows[0].failure,'MODEL_FORMAT');
    const malformed=await exercise('malformed',{direction:'malformed repairs'});
    const invalid=malformed.generations[0].rows[0];
    assert.equal(invalid.failure,'MODEL_FORMAT');
    assert.match(invalid.detail,/after 2 format corrections/);
    const cross=await exercise('cross',{...clock,evaluationMode:'cross_sectional'});
    assert.equal(cross.error,'NO_RESEARCH_LABELS');
    assert.deepEqual(scoredModes,[undefined,'time_series']);
    const swarm=await exercise('swarm',{...clock,evaluationMode:'time_series',walkForwardFolds:0,
      rules:{...paper,initial:2,children:2,parallel:2,generations:1}},scoreStarted.promise);
    assert.equal(swarm.status,'completed',swarm.error);
    const [first,second]=swarm.generations;
    assert.ok(first.lead.sessionId);
    assert.equal(second.lead.sessionId,first.lead.sessionId);
    const sessions=[first.lead.sessionId];
    for(const gen of [first,second])for(const row of gen.rows){
      assert.equal(row.brief,gen.lead.briefs[row.role]);
      assert.ok(row.sessions.miner&&row.sessions.reviewer);
      sessions.push(row.sessions.miner,row.sessions.reviewer);
      assert.equal(row.revisions[0].operator,gen===first?'factor-seed':'factor-mutate');
      for(const [i,repair] of row.revisions.slice(1).entries()){
        assert.equal(repair.operator,'factor-repair');
        assert.deepEqual(repair.parentRevisionIds,[row.revisions[i].revisionId]);
      }
      assert.equal(row.reviews[0].revisionId,row.revisions[0].revisionId);
    }
    assert.equal(new Set(sessions).size,sessions.length);
    assert.deepEqual(second.rows[0].revisions[0].parentRevisionIds,[first.rows[1].revisions[1].revisionId]);
    const lead=histories.findLast(turns=>turns[0].includes('\n{"lenses":'));
    assert.equal(lead?.length,4);
    assert.ok(lead[2].includes('Validation complete')&&lead[2].includes('The generated function is missing its body.'));
    const branchHistory=(stage:(prompt:string)=>boolean)=>histories.findLast(turns=>turns.at(-1)!.includes('Branch 0.0 ·')&&stage(turns.at(-1)!))!;
    const miner=branchHistory(isRepair), reviewer=branchHistory(isReview);
    assert.ok(miner.some(isGuidance)&&miner.some(p=>p.includes('name: factor-seed')));
    assert.equal(miner.filter(p=>p.includes('name: factor-repair')).length,2);
    assert.ok(miner.some(p=>p.includes('The generated function is missing its body.'))&&miner.at(-1)!.includes('Restore the last observation.'));
    assert.ok(first.rows[0].reviews.some(r=>r.stage.includes(':code_quality:'))&&first.rows[0].reviews.some(r=>r.stage.includes(':judge:')));
    assert.ok(reviewer.every(isReview)&&miner.every(p=>!isReview(p)));
    assert.ok([...miner,...reviewer].every(p=>p.includes('Lead brief: '+first.rows[0].brief)&&!p.includes('Branch 0.1 ·')));
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('walk-forward resumes the expanding training window and tests only its selected factor',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-walk-forward-'));
  const ns=(minutes:number)=>String(minutes*60_000_000_000);
  const folds=[30,40,50].map(start=>({trainStartNs:ns(0),testStartNs:ns(start),testEndNs:ns(start+10)}));
  const inputs={fields:['observed']};
  const unsupported={failure:'MISSING_VALUES',detail:'Too few observed values in this window.'};
  const interrupted=Promise.withResolvers<void>();
  const calls:string[]=[],latePrompts:string[]=[],released:string[]=[];
  let restart=true;
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'One score per observation',
    prepare:async()=>({rows:30,labelRows:25,columns:['observed'],walkForward:{discoveryEndNs:ns(30),folds}}),
    release:async id=>{released.push(id);},
    score:async(code,_config,signal,mode,required,window)=>{
      assert.equal(mode,'time_series');
      assert.deepEqual(required,inputs);
      if(!window)return {scores:{quality:Number(code.at(-1))+1}};
      const train=window.startNs===ns(0);
      const index=folds.findIndex(f=>train?f.testStartNs===window.endNs:
        f.testStartNs===window.startNs&&f.testEndNs===window.endNs);
      assert.ok(index>=0);
      calls.push(`${train?'train':'test'}:${index}:${code}`);
      if(!train)return index===0?{scores:{quality:-0.75}}:unsupported;
      if(index===1&&code==='0.1'&&restart){
        interrupted.resolve();
        await delay(30_000,undefined,{signal});
      }
      return index===1?{scores:{quality:code==='0.1'?4:2}}:unsupported;
    }
  },async(_api,_ctx,id,prompt)=>{
    if(calls.length)latePrompts.push(id);
    assert.ok(prompt.includes(JSON.stringify({startNs:ns(0),endExclusiveNs:ns(30)})));
    if(id.startsWith('lead:'))return JSON.stringify({briefs:Object.fromEntries(roles.map(r=>[r.name,'Test '+r.name]))});
    if(id.startsWith('feedback:'))return '{"summary":"Discovery complete"}';
    if(id.endsWith(':guidance'))return '{"guidance":"Use observed values"}';
    if(id.includes(':code_quality:')||id.includes(':judge:'))return '{"pass":true,"reason":"Matches the hypothesis"}';
    return JSON.stringify({name:id,hypothesis:'Observed values predict the target.',formula:'observed',
      code:id.split(':')[0],evaluationMode:'time_series',inputs});
  });
  let h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx),id='walk';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[]};
      return tx.createTask(Run,{id,seed:1,horizon:5,decisionIntervalSeconds:60,walkForwardFolds:3,
        rules:{...paper,initial:3,generations:0,elite:0,eliteFloors:[0]}},{ownership:{kind:'conversation'}});
    },ctx);
    const waitCtx=withAbortSignal(AbortSignal.timeout(10_000),ctx);
    h.resume();
    await Promise.race([interrupted.promise,h.waitForTask(task,waitCtx).then(()=>assert.fail('Expected the second training window'))]);
    assert.equal((await h.snapshot(Runs,root.id,ctx))!.runs[id].walkForward.folds.length,1);
    assert.deepEqual(released,[]);
    await h.close(ctx);
    restart=false;
    h=await openHarness(dir,extension);h.resume();
    await h.waitForTask(task,waitCtx);
    const run=(await h.snapshot(Runs,root.id,ctx))!.runs[id],wf=run.walkForward;
    assert.equal(run.status,'completed');
    assert.deepEqual(run.generations[0].elites,['0.2','0.1']);
    assert.deepEqual(wf.folds.map(f=>f.selected),['0.2','0.1',null]);
    assert.deepEqual(wf.folds.map(f=>f.selectedRevisionId),['0.2@1','0.1@1',null]);
    assert.deepEqual(wf.folds.map(f=>f.test),[{scores:{quality:-0.75}},unsupported,null]);
    assert.equal(wf.scoredFolds,1);
    assert.deepEqual(wf.meanTestScores,{quality:-0.75});
    assert.deepEqual(calls,['test:0:0.2','train:1:0.2','train:1:0.1','train:1:0.1','test:1:0.1','train:2:0.2','train:2:0.1']);
    assert.deepEqual(latePrompts,[]);
    assert.deepEqual(released,[id]);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});
