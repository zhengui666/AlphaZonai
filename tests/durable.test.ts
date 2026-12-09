import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFile,mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {Harness,createRegistry,defineExtension,defineTask} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createModels} from '@earendil-works/pi-ai/models';
import {createCogAlpha,Runs,Resume,setModelSpeed,setRunParallel} from '../src/extension.ts';
import {FactorRecord,localDefinition,saveLibraryRevision,setLibraryEvaluation} from '../src/factor-library.ts';
import {minute,paper,type Candidate,type EvaluationMode} from '../src/method.ts';
import type {ModelChoice,ResearchProfiles} from '../src/model-settings.ts';
import {createShadowTask,lockShadow,type ShadowPolicy} from '../src/shadow.ts';

async function openHarness(dir:string,extension:ReturnType<typeof createCogAlpha>['extension'],models=createModels()){
  const registry=createRegistry();registry.install(extension);
  return Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{models,registry},ctx);
}

function reviewReply(codeQualityReason?:string,logicReason?:string){
  return JSON.stringify({
    codeQuality:{pass:!codeQualityReason,reason:codeQualityReason??'Implementation matches the declared inputs.'},
    logic:{pass:!logicReason,reason:logicReason??'Formula matches the hypothesis.'},
  });
}

async function scriptedModels(reply:(users:string[],signal:AbortSignal,choice:ModelChoice,session:string,transcript:any)=>Promise<string|{id:string;name:string;arguments:Record<string,unknown>}>|string|{id:string;name:string;arguments:Record<string,unknown>}){
  const {openaiProvider}=await import('@earendil-works/pi-ai/providers/openai');
  const {openaiCodexProvider}=await import('@earendil-works/pi-ai/providers/openai-codex');
  const {createAssistantMessageEventStream}=await import('@earendil-works/pi-ai');
  const provider=openaiProvider(),model=provider.getModels().find(x=>x.id==='gpt-5.4')!;
  const stream=(m:any,transcript:any,options:any)=>{
    const users=transcript.messages.filter((x:any)=>x.role==='user').map((x:any)=>
      typeof x.content==='string'?x.content:x.content.map((part:any)=>part.text).join(''));
    const message={role:'assistant',api:m.api,provider:m.provider,model:m.id,timestamp:Date.now(),
      usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}} as const;
    const channel=createAssistantMessageEventStream();
    void (async()=>{
      try{
        const payload=await options.onPayload?.({model:m.id},m);
        const value=await reply(users,options.signal,{provider:m.provider,model:m.id,thinking:options.reasoning??'off',
          speed:payload?.service_tier??null},options.sessionId,transcript);
        if(typeof value==='string')channel.push({type:'done',reason:'stop',message:{...message,stopReason:'stop',content:[{type:'text',text:value}]}});
        else channel.push({type:'done',reason:'toolUse',message:{...message,stopReason:'toolUse',content:[{type:'toolCall',...value}]}});
      }catch(error){
        channel.push({type:'error',reason:'error',error:{...message,stopReason:'error',content:[],errorMessage:String(error)}});
      }
    })();
    return channel;
  };
  const models=createModels();
  for(const p of [provider,openaiCodexProvider()]){
    models.setProvider({...p,auth:{apiKey:{name:'Test transport',resolve:async()=>({auth:{apiKey:'test-transport'},source:'test'})}},stream,streamSimple:stream});
  }
  return {models,model};
}

test('Pi starts the entire seed and injected generations by default and keeps plan order',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-full-generation-'));
  const rules={...minute,initial:10,parents:2,children:9,inject:3,injectEvery:1,generations:1};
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
    if(action==='review'||stage==='promotion')return reviewReply();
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
        const draft=await h.snapshot(FactorRecord,`local:${id}:${last}@1`,ctx);
        assert.equal(draft?.validation,'draft');
        assert.equal(draft.code,last);
        assert.equal(draft.evaluation,undefined);
        assert.deepEqual((await snapshot()).generations,[]);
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
    const crossed=offspring.find(row=>row.operation==='crossover_mutation');
    assert.deepEqual(crossed.revisions.map(r=>r.stage),['crossover','mutation']);
    assert.deepEqual(crossed.reviews.filter(r=>!r.stage.startsWith('promotion:')).map(r=>r.stage),
      ['crossover:code_quality:0','crossover:judge:0','final:code_quality:0','final:judge:0']);
  }finally{
    for(const gate of gates.values())gate.resolve();
    await h.close(ctx);await rm(dir,{recursive:true,force:true});
  }
});

test('local parents with the same candidate alias stay distinct and crossover requires a shared evaluation mode',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-library-modes-'));
  const modes:EvaluationMode[]=['time_series','time_series','cross_sectional'];
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Use price.',
    prepare:async()=>({columns:['price'],rows:40,labelRows:30,decisionLabelRows:20,instruments:5}),
    score:async(code,_config,_signal,mode)=>{
      assert.equal(mode,modes[Number(code.at(-1))]);
      return {scores:{quality:Number(code.at(-1))}};
    },
  },async(_api,_ctx,id)=>{
    if(id.startsWith('feedback:'))return '{"summary":"Scored all three."}';
    if(id.includes(':review:')||id.endsWith(':promotion'))return reviewReply();
    return JSON.stringify({name:id,hypothesis:'Test the price level.',formula:'price',code:'price '+id.split(':')[0],inputs:{fields:['price']}});
  });
  const h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx),runId='reuse',ids:string[]=[];
    const task=await root.commit(async tx=>{
      for(const [i,evaluationMode] of modes.entries()){
        const source:Candidate={id:'0.0',parents:[],operation:'seed',role:'Liquidity',mode:'',reviews:[],revisions:[{
          name:'Native price '+i,stage:'generation',hypothesis:'Price level predicts returns.',formula:'price',
          code:'def factor(df): return df.price',inputs:{fields:['price']},evaluationMode,
        }]};
        const definition=localDefinition('previous-'+i,source,0);
        await saveLibraryRevision(tx,definition);
        await setLibraryEvaluation(tx,definition.id,'eligible',{runId:definition.runId!,scope:{evaluationMode},scores:{quality:11}});
        ids.push(definition.id);
      }
      (await tx.doc(Runs,root.id)).runs[runId]={id:runId,status:'queued',generations:[]};
      return tx.createTask(Run,{id:runId,seed:1,rules:{...minute,initial:3,generations:0},decisionIntervalSeconds:60,
        parentRevisionIds:ids},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(5_000),ctx));
    const run=(await h.snapshot(Runs,root.id,ctx))!.runs[runId];
    assert.deepEqual(run.parentSelection.eligible,ids);
    const [first,cross,fallback]=run.generations[0].rows;
    assert.deepEqual([first.operation,cross.operation,fallback.operation],['mutation','crossover','mutation']);
    assert.deepEqual([first,cross,fallback].map(row=>row.scores?.quality),[0,1,2]);
    assert.deepEqual(cross.revisions[0].parentLibraryIds,[ids[1],ids[0]]);
    assert.deepEqual(fallback.revisions[0].parentLibraryIds,[ids[2]]);
    assert.equal(fallback.revisions[0].evaluationMode,'cross_sectional');
    assert.match(fallback.parentFallback,/same evaluation mode/);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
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
    if(id.startsWith('0.3:final:review:'))return reviewReply(undefined,'The formula contradicts the hypothesis');
    if(id.includes(':review:')||id.endsWith(':promotion'))return reviewReply();
    const code=id.split(':')[0];
    return JSON.stringify({name:id,hypothesis:'Evidence ranking',formula:'example',code,evaluationMode:code==='0.1'?'time_series':'cross_sectional'});
  });
  let h=await openHarness(dir,extension);
  try {
    const root=await h.root(ctx);
    const id='run',rules={...paper,initial:4,children:3,generations:0,parallel:2,repairs:1};
    // A run saved before Lead planning resumes at the boundary with its explicit slot limit.
    const legacyRun=defineTask({...Run.definition,version:1});
    const task=await root.commit(async tx=>{
      const doc=await tx.doc(Runs,root.id);
      doc.runs[id]={id,status:'queued',generations:[],current:0,limit:0,pause:true};
      return tx.createTask(legacyRun,{id,seed:1,rules,direction,horizon:5,decisionIntervalSeconds:10,maxQuoteAgeSeconds:2,data:{data_cls:'nautilus_trader.model.data:TradeTick'}},{ownership:{kind:'conversation'}});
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
    for(const stage of ['factorScoring','generation','queue','review'])
      assert.ok(Number.isFinite(rows[1].timingsMs[stage]),stage);
    assert.equal(rows[1].timingsMs.reviewRepair,undefined);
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
    assert.match(rows[3].detail,/did not change/);
    assert.equal(rows[3].revisions.length,1);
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

test('bounded mixed repairs preserve declarations and continue across a restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-repair-'));
  const workers={stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})};
  const codes=[
    'def factor(df) return df.price',
    'def factor(df) return df.price.copy()',
    'def factor(df): return df.unknown',
    'def factor(df): return df.bar_type.copy()',
    'def factor(df): return df.price.where(df.bar_type.notna()).reset_index(drop=True)',
    'def factor(df): return df.price.copy().where(df.bar_type.notna()).reset_index(drop=True)',
    'def factor(df): return -df.price.where(df.bar_type.notna())',
    'def factor(df): return df.price.where(df.bar_type.notna())'
  ];
  const syntaxError='SyntaxError on line 1, missing colon';
  const unknownField='unknown is absent from the feature columns';
  const syntaxCodes=codes.slice(0,2);
  const reasons=[syntaxError,syntaxError,unknownField,'Use price as the signal; bar_type is only a required input.'];
  const detail='The returned RangeIndex differs from the input MultiIndex (ts, instrument).';
  const diagnostics=[...reasons,detail,detail], logicAttempt=diagnostics.length;
  const misalignedCodes=codes.slice(reasons.length,logicAttempt);
  const logicReason='Negating price reverses the direction specified by the formula.';
  const hypothesis='The latest price ranks instruments by observed price level.';
  const inputs={fields:['price'],minHistory:5,windowSeconds:120,maxAgeSeconds:5};
  const fixed={...inputs,fields:['price','bar_type']};
  const draft=(code:string,relax=false,addField=false,initial=false)=>JSON.stringify({name:'Price level',hypothesis:relax?'Different effect':hypothesis,
    formula:relax?'0':'price',inputs:relax?{minHistory:1,windowSeconds:240,maxAgeSeconds:10,...(addField?{fields:['bar_type','bar_type']}:{})}:initial?inputs:fixed,code,evaluationMode:'cross_sectional'});
  const prompts=new Map<string,string>();
  const scored:string[]=[];
  const repairing=Promise.withResolvers<void>();
  const waitingForPreflight=Promise.withResolvers<void>(), startPreflight=Promise.withResolvers<void>();
  const runningPreflight=Promise.withResolvers<void>(), finishPreflight=Promise.withResolvers<void>();
  let trackTiming=true;
  let interruptRepair=true;
  const {extension,Run}=createCogAlpha(workers,{
    keys:['quality'],contract:'Return a factor aligned to the input index.',
    prepare:async()=>({rows:30,instruments:6,columns:['price','bar_type'],labelRows:0,decisionLabelRows:20}),
    preflight:async(code,_config,_signal,_mode,_inputs,timing)=>{
      if(trackTiming){
        trackTiming=false;
        await timing!('preflightWait'); waitingForPreflight.resolve();
        await startPreflight.promise;
        await timing!('preflight'); runningPreflight.resolve();
        await finishPreflight.promise;
      }
      return syntaxCodes.includes(code)?{failure:'FACTOR_INPUT',detail:syntaxError}:{};
    },
    score:async(code,_config,_signal,mode,requirements)=>{
      assert.equal(mode,'cross_sectional');
      assert.deepEqual(requirements,fixed);
      scored.push(code);
      return misalignedCodes.includes(code)?{failure:'OUTPUT_ALIGNMENT',detail}:{scores:{quality:0.9}};
    }
  },async(api,_ctx,id,prompt)=>{
    prompts.set(id,prompt);
    if(id.endsWith(':guidance'))return '{"guidance":"Rank observed prices"}';
    if(id.endsWith(':generation'))return draft(codes[0],false,false,true);
    if(id.startsWith('feedback:'))return '{"summary":"Price level evaluated"}';
    const attempt=Number(id.split(':').at(-1));
    if(id.includes(':review:')){
      if(attempt>=3)assert.ok(prompt.includes('"inputs":'+JSON.stringify(fixed)), 'Corrected declarations must reach the next review');
      return reviewReply(reasons[attempt],attempt===logicAttempt?logicReason:undefined);
    }
    if(id.includes(':runtime_repair:')&&attempt===logicAttempt-1&&interruptRepair){
      repairing.resolve();
      await delay(30_000,undefined,{signal:api.signal});
    }
    assert.ok(codes[attempt+1],`Unexpected repair ${id}`);
    return draft(codes[attempt+1],!id.includes(':logic_improvement:'),attempt===2);
  });
  let h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs.repair={id:'repair',status:'queued',generations:[],current:0,limit:0};
      return tx.createTask(Run,{id:'repair',seed:1,decisionIntervalSeconds:10,maxQuoteAgeSeconds:2,
        rules:{...paper,initial:1,generations:0,repairs:7}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const waitCtx=withAbortSignal(AbortSignal.timeout(10_000),ctx);
    const premature=h.waitForTask(task,waitCtx).then(()=>assert.fail('Run settled before preflight timing was recorded'));
    await Promise.race([waitingForPreflight.promise,premature]);
    assert.equal((await h.snapshot(Runs,root.id,ctx))!.runs.repair.progress.active['0.0'].stage,'preflightWait');
    await delay(20);
    startPreflight.resolve();
    await Promise.race([runningPreflight.promise,premature]);
    const checking=(await h.snapshot(Runs,root.id,ctx))!.runs.repair.progress.active['0.0'];
    assert.equal(checking.stage,'preflight');
    assert.ok(checking.timingsMs.preflightWait>=15);
    finishPreflight.resolve();
    await Promise.race([repairing.promise,h.waitForTask(task,waitCtx).then(()=>assert.fail('Run settled before requesting the evaluator repair'))]);
    const pending=(await h.snapshot(Runs,root.id,ctx))!.runs.repair;
    assert.equal(pending.progress.completed,0);
    assert.equal(pending.progress.total,1);
    assert.equal(pending.progress.active['0.0'].stage,'repair');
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
    assert.deepEqual(row.revisions.map(r=>r.inputs),codes.map((_,i)=>i<3?inputs:fixed));
    assert.ok(row.revisions.every(r=>r.evaluationMode==='cross_sectional'));
    assert.ok(row.revisions.every(r=>r.hypothesis===hypothesis&&r.formula==='price'));
    assert.deepEqual(scored,[...misalignedCodes,codes.at(-1)]);
    assert.deepEqual(row.reviews.filter(r=>r.stage.includes(':code_quality:')&&!r.pass).map(r=>r.reason),reasons.slice(syntaxCodes.length));
    assert.equal(row.reviews.filter(r=>r.stage.includes(':preflight:')&&!r.pass&&r.reason.includes(syntaxError)).length,syntaxCodes.length);
    assert.equal(row.reviews.filter(r=>!r.pass&&r.reason.includes(detail)).length,misalignedCodes.length);
    for(const [attempt,reason] of diagnostics.entries()){
      const stage=attempt>=syntaxCodes.length&&attempt<reasons.length?'code_repair':'runtime_repair';
      const prompt=prompts.get(`0.0:final:${stage}:${attempt}`)!;
      assert.ok(prompt.includes(reason),prompt);
      assert.ok(prompt.includes(codes[attempt]),prompt);
      assert.ok(prompt.includes(hypothesis),prompt);
    }
    for(const [attempt,code] of codes.entries()){
      const prompt=prompts.get(`0.0:final:review:${attempt}`);
      if(syntaxCodes.includes(code))assert.equal(prompt,undefined,'Invalid syntax must skip the model reviewer');
      else assert.ok(prompt?.includes(code));
    }
    assert.ok(prompts.get(`0.0:final:logic_improvement:${logicAttempt}`)?.includes(logicReason));
    for(const stage of ['preflightWait','preflight','review','repair','factorScoring'])
      assert.ok(Number.isFinite(row.timingsMs[stage]),stage);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('reviewer corrects an exact declaration and missing data facts never become coding repairs',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-repair-declarations-'));
  const old={fields:['price','volume'],minHistory:1801,windowSeconds:1800,maxAgeSeconds:3};
  const corrected={fields:['price'],minHistory:1345,windowSeconds:1500,maxAgeSeconds:2};
  const prompted:string[]=[];
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Return an aligned factor.',
    prepare:async()=>({rows:30,labelRows:20,columns:['price','volume']}),
    preflight:async(code,_config,_signal,_mode,inputs)=>code==='0.0'&&inputs?.minHistory===1801?
      {failure:'INSUFFICIENT_INPUT_COVERAGE',detail:'No rows meet the erroneous lookback.'}:{},
    score:async(code,_config,_signal,_mode,inputs)=>{
      assert.notEqual(code,'0.1','A factor without its required data unit cannot be scored');
      assert.deepEqual(inputs,corrected);
      return {scores:{quality:0.9}};
    }
  },async(_api,_ctx,id,prompt)=>{
    prompted.push(id);
    const [candidate,stage]=id.split(':');
    if(candidate==='feedback')return '{"summary":"Recorded outcomes"}';
    if(candidate==='lead'){
      const {lenses}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"lenses":'))!);
      return JSON.stringify({briefs:Object.fromEntries(lenses.map((lens:{name:string})=>[lens.name,'Use the existing fields.']))});
    }
    if(stage==='guidance')return '{"guidance":"Use a native observation"}';
    assert.ok(prompt.includes('"fieldUnits":{"price":"USD per base unit"}'));
    if(id.includes(':eligibility_review:')){
      assert.ok(prompt.includes('No rows meet the erroneous lookback.'));
      return JSON.stringify({codeQuality:{pass:false,reason:'The actual formula needs 1345 rows and no volume.',inputCorrection:corrected},logic:{pass:true,reason:'Unchanged.'}});
    }
    if(id.includes(':review:')&&candidate==='0.1')return JSON.stringify({codeQuality:{pass:true,reason:'Syntax valid.'},logic:{pass:false,reason:'Need to know whether volume is quote notional.'},missingUnit:'volume'});
    if(id==='0.2:final:review:0')return JSON.stringify({codeQuality:{pass:false,reason:'Wrong declared inputs and alignment.',inputCorrection:corrected},logic:{pass:true,reason:'Unchanged.'}});
    if(id.includes(':review:')||stage==='promotion')return reviewReply();
    if(id.includes(':code_repair:'))return JSON.stringify({name:'Coder rename',hypothesis:'Unrelated',formula:'0',code:'aligned',inputs:{minHistory:1}});
    return JSON.stringify({name:candidate,hypothesis:'Price predicts returns.',formula:'price',code:candidate,inputs:old});
  });
  const h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx),id='declarations';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[]};
      return tx.createTask(Run,{id,seed:1,fieldUnits:{price:'USD per base unit'},leadPlanning:true,
        rules:{...paper,initial:3,parallel:1,generations:0}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(8_000),ctx));
    const [preflight,missing,implementation]=(await h.snapshot(Runs,root.id,ctx))!.runs[id].generations[0].rows;
    assert.deepEqual(preflight.revisions.map(r=>[r.code,r.inputs]),[['0.0',old],['0.0',corrected]]);
    assert.deepEqual(implementation.revisions.map(r=>[r.name,r.code,r.inputs]),[['0.2','0.2',old],['0.2','aligned',corrected]]);
    assert.equal(missing.failure,'DATA_UNIT_UNKNOWN');
    assert.match(missing.detail,/volume/);
    assert.deepEqual(prompted.filter(id=>id.includes(':code_repair:')),['0.2:final:code_repair:0']);
    assert.equal(preflight.scores.quality,0.9);
    assert.equal(implementation.scores.quality,0.9);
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
      // Two evaluator-detected code defects precede this candidate's first coverage check.
      const coverageAttempt=id==='0.1'?Number(attempt)-2:Number(attempt);
      if(coverageAttempt<0)return {failure:'OUTPUT_ALIGNMENT',detail:'Preserve the input index.'};
      const outputMissing=counts[id][coverageAttempt];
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
    if(action==='review'||stage==='promotion')return reviewReply();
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
    const [stalled,mixed,exhausted,unsupported]=(await h.snapshot(Runs,root.id,ctx))!.runs.coverage.generations[0].rows;
    assert.equal(stalled.failure,'MISSING_VALUES');
    assert.equal(stalled.revisions.length,2);
    assert.match(stalled.detail,/895 eligible rows.*10%/);
    assert.equal(stalled.coverage.outputMissing,895);
    assert.equal(mixed.failure,'MISSING_VALUES');
    assert.equal(mixed.revisions.length,3);
    assert.equal(mixed.coverage.outputMissing,900);
    assert.match(mixed.detail,/repair limit \(2\)/);
    assert.equal(exhausted.failure,'MISSING_VALUES');
    assert.match(exhausted.detail,/600 eligible rows.*repair limit \(2\)/);
    assert.equal(exhausted.revisions.length,3);
    assert.equal(unsupported.failure,'MISSING_VALUES');
    assert.equal(unsupported.revisions.length,2);
    assert.match(unsupported.detail,/201 eligible rows.*supported sample/);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('a partial Lead plan, both review criteria and independent promotion gate a generation',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-candidate-review-'));
  const prompts=new Map<string,string>(),scored:string[]=[];
  const qualityByCandidate=new Map([['0.0',0.1],['0.1',0.95],['0.2',0.5],['0.4',0.5]]);
  let missingLens='',planningStarted=0,planningEnded=0;
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Use the observed value.',
    prepare:async()=>({rows:30,labelRows:20,columns:['value']}),
    score:async code=>{
      scored.push(code);
      const candidate=code.split(':')[0];
      assert.ok(qualityByCandidate.has(candidate),'Rejected candidate reached scoring: '+candidate);
      return {scores:{quality:qualityByCandidate.get(candidate)}};
    }
  },async(_api,_ctx,id,prompt)=>{
    assert.ok(!prompts.has(id),'Duplicate model call '+id);
    prompts.set(id,prompt);
    if(id==='lead:0'){
      planningStarted=Date.now();
      const {lenses}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"lenses":'))!);
      missingLens=lenses[1].name;
      return JSON.stringify({briefs:Object.fromEntries(lenses.filter(r=>r.name!==missingLens).map(r=>[r.name,'Use value for '+r.name]))});
    }
    if(id.startsWith('lead:')){
      await delay(15);
      planningEnded=Date.now();
      return JSON.stringify({briefs:{[missingLens]:'   '}});
    }
    if(id.startsWith('feedback:'))return '{"summary":"Recorded outcomes"}';
    const [candidate,phase,action,index]=id.split(':');
    if(phase==='guidance')return '{"guidance":"Fallback guidance using value"}';
    if(phase==='promotion')return reviewReply(undefined,'Independent reviewer found a circular prediction.');
    if(action==='review'){
      if(candidate==='0.5')return '{"codeQuality":{"pass":true,"reason":"OK"}}';
      const codeFailure=(candidate==='0.2'&&Number(index)<2)||(candidate==='0.4'&&index==='0');
      const logicFailure=candidate==='0.3'||(candidate==='0.4'&&index==='0');
      return reviewReply(codeFailure?'Index alignment will fail.':undefined,logicFailure?'Formula reverses the predicted direction.':undefined);
    }
    return JSON.stringify({name:candidate,hypothesis:'Value predicts an increase.',formula:'value',code:id});
  });
  const h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx),id='review';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[]};
      return tx.createTask(Run,{id,seed:1,leadPlanning:true,rules:{...paper,initial:6,generations:0,repairs:2}},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(8_000),ctx));
    const run=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(run.status,'completed',run.error);
    const [gen]=run.generations,[clean,top,fixedCode,badLogic,both,malformed]=gen.rows;
    assert.ok(gen.timingsMs.leadPlanning>=planningEnded-planningStarted);
    for(const row of gen.rows){
      const candidateMs=Object.values<number>(row.timingsMs).reduce((a,b)=>a+b,0);
      assert.ok(gen.timingsMs.wall>=gen.timingsMs.leadPlanning+candidateMs,'Lead planning precedes the candidate timers');
    }
    const ids=[...prompts.keys()];
    assert.deepEqual(ids.filter(id=>id.startsWith('0.0:')),['0.0:generation','0.0:final:review:0']);
    assert.ok(prompts.get('0.0:generation')!.includes('Use value for '+clean.role));
    assert.deepEqual(ids.filter(id=>id.endsWith(':guidance')),['0.1:guidance']);
    assert.ok(prompts.get('0.1:generation')!.includes('Fallback guidance using value'));
    assert.deepEqual([fixedCode.failure,badLogic.failure,malformed.failure],[undefined,'LOGIC','MODEL_FORMAT']);
    assert.equal(fixedCode.reviews.filter(r=>r.stage.includes(':code_quality:')&&!r.pass).length,2);
    assert.ok(ids.includes('0.5:final:review:0:format:1'));
    assert.equal(malformed.reviews.length,0,'An incomplete reply cannot commit a single passing verdict');
    assert.deepEqual(both.reviews.filter(r=>r.stage.endsWith(':0')).map(r=>[r.stage,r.pass]),[
      ['final:code_quality:0',false],['final:judge:0',false]]);
    assert.ok(!ids.includes('0.4:final:code_repair:0'),'Do not repair a superseded implementation before redesign');
    const redesign=prompts.get('0.4:final:logic_improvement:0')!;
    assert.ok(redesign.includes('Formula reverses the predicted direction.'));
    assert.ok(redesign.includes('Index alignment will fail.'),'Keep both verdicts for legacy single-role repairs');
    assert.deepEqual(scored.sort(),['0.0:generation','0.1:generation','0.2:final:code_repair:1','0.4:final:logic_improvement:0']);
    assert.deepEqual(ids.filter(id=>id.endsWith(':promotion')),['0.1:promotion']);
    assert.equal(top.promotion.status,'rejected');
    assert.equal(top.scores.quality,0.95);
    assert.ok(top.reviews.some(r=>r.stage==='promotion:judge'&&!r.pass));
    assert.ok(!gen.elites.includes(top.id)&&!gen.parents.includes(top.id));
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('a parked candidate with the old review contract resumes with the original request keys',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-legacy-review-'));
  const calls:string[]=[];
  const {extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Use the supplied field.',
    prepare:async()=>assert.fail('Already prepared'),
    preflight:async()=>assert.fail('A persisted v1 review uses its existing steps'),
    score:async()=>({scores:{quality:0.8}}),
  },async(_api,_ctx,id)=>{
    calls.push(id);return '{"pass":true,"reason":"Matches the observations."}';
  });
  const candidate=extension.tasks!.find(t=>t.definition.name==='alphazonai.candidate')!;
  const role={name:'Liquidity',tier:3,guide:'Test observations.'};
  const row={id:'0.0',operation:'seed',role:role.name,mode:'Light rewrite.',parents:[],reviews:[],
    revisions:[{stage:'generation',code:'saved code',name:'Saved',hypothesis:'Test observations',formula:'price'}]};
  const old=defineTask({
    ...candidate.definition,initial:()=>({phase:'check',row,tag:'final',attempt:0,logicRepairs:0}),
    phases:{check:async(task,api,ctx)=>api.commit(()=>({status:'sleeping',checkpoint:task.state.checkpoint,signals:[Resume.key('review')]}),ctx)}
  });
  let h=await openHarness(dir,{...extension,tasks:[old]});
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs.legacy={id:'legacy',generations:[],progress:{completed:0,total:1,
        active:{'0.0':{since:Date.now(),stage:'reviewRepair',timingsMs:{generation:20}}}}};
      return tx.createTask(old,{id:row.id,config:{id:'legacy',rules:paper},role,mode:row.mode,ancestors:[],operation:'seed',sampling:1},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await t.waitFor(async()=>assert.equal((await h.commit(tx=>tx.task(task),ctx))!.state.status,'sleeping'),{timeout:5_000});
    await h.close(ctx);
    h=await openHarness(dir,extension);
    await h.commit(tx=>tx.signal(task,Resume,'review',{action:'resume'}),ctx);
    h.resume();
    const settled=await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(5_000),ctx));
    assert.equal(settled.state.outcome.status,'completed');
    const result=settled.state.outcome.result;
    assert.deepEqual(calls,['0.0:final:code_quality:0','0.0:final:judge:0']);
    assert.deepEqual(result.scores,{quality:0.8});
    assert.equal(result.timingsMs.generation,20);
    assert.ok(Number.isFinite(result.timingsMs.reviewRepair));
    assert.equal((await h.commit(tx=>tx.scanTasks({kind:'alphazonai.candidate'},10),ctx)).items.length,1);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('promotion resumes the same submissions, respects the slot limit and backfills above the original cutoff',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-promotion-resume-'));
  const started=new Set<string>();
  let holdPromotions=true;
  const {models,model}=await scriptedModels(async(users,signal)=>{
    const prompt=users.at(-1)!;
    const plan=prompt.split('\n').find(line=>line.startsWith('{"lenses":'));
    if(plan)return JSON.stringify({briefs:Object.fromEntries(JSON.parse(plan).lenses.map(r=>[r.name,'Rank the observed value.']))});
    if(prompt.includes('{"summary":"..."}'))return '{"summary":"Compared all candidates."}';
    const id=prompt.match(/\nBranch (\d+\.\d+) · /)![1];
    if(prompt.includes('Independently confirm this revision for promotion.')){
      started.add(id);
      if(holdPromotions)await delay(30_000,undefined,{signal});
      return id==='0.7'?'{}':reviewReply();
    }
    if(prompt.includes('codeQuality'))return reviewReply();
    return JSON.stringify({name:id,hypothesis:'Value ranks the samples.',formula:'value',code:id});
  });
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Rank by value.',
    prepare:async()=>({rows:30,labelRows:20,columns:['value']}),
    score:async code=>({scores:{quality:Number(code.split('.')[1])}}),
  });
  let h=await openHarness(dir,extension,models);
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const rules={...paper,initial:8,parents:3,parallel:2,qualified:0.25,elite:0.95,generations:0,repairs:0};
    const id='backfill';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[]};
      return tx.createTask(Run,{id,seed:1,leadPlanning:true,rules},{ownership:{kind:'conversation'}});
    },ctx);
    const promotions=async()=>(await h.commit(tx=>tx.scanTasks({kind:'alphazonai.confirm_promotion'},20),ctx)).items;
    h.resume();
    await t.waitFor(()=>assert.equal(started.size,rules.parallel),{timeout:8_000,interval:10});
    const before=await promotions();
    const admitted=(await h.inspect(ctx)).submissions.filter(s=>s.requestId?.endsWith(':promotion'));
    assert.equal(before.length,rules.parallel);
    assert.equal(admitted.length,rules.parallel);
    await h.close(ctx);
    holdPromotions=false;
    h=await openHarness(dir,extension,models);
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const [gen]=(await h.snapshot(Runs,root.id,ctx))!.runs[id].generations;
    assert.deepEqual(gen.parents,['0.6','0.5','0.4']);
    assert.deepEqual(gen.elites,[]);
    assert.equal(gen.qualified[0],1.75);
    assert.ok(Math.abs(gen.elite[0]-6.65)<1e-9);
    assert.equal(gen.rows[7].promotion.status,'unconfirmed');
    assert.equal(gen.rows[7].scores.quality,7);
    const after=await promotions();
    assert.deepEqual(after.map(t=>t.input.id).sort(),['0.4','0.5','0.6','0.7']);
    for(const prior of before)assert.ok(after.some(t=>t.id===prior.id&&t.input.revision.revisionId===prior.input.revision.revisionId));
    for(const {startedAt,input} of after){
      const concurrent=after.filter(t=>t.startedAt! <= startedAt! && t.endedAt! > startedAt!);
      assert.ok(concurrent.length<=rules.parallel);
      const row=gen.rows.find(r=>r.id===input.id);
      const history=await (await h.conversation(row.promotion.sessionId,ctx))!.context(ctx);
      assert.equal(history.messages.filter(m=>m.role==='user').length,1,'Each promoted revision has one submitted prompt');
    }
    for(const first of admitted){
      const submission=await h.commit(tx=>tx.submission(first.id),ctx);
      assert.equal(submission?.status,'done');
      const row=gen.rows.find(r=>r.id+':promotion'===first.requestId);
      assert.equal(submission?.conversationId,row.promotion.sessionId);
    }
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('Pi native conversations return generation, review, and repair responses',async()=>{
  const seen:string[]=[], speed:unknown[]=[], histories:string[][]=[];
  const isGuidance=(prompt:string)=>prompt.includes('{"guidance":"..."}');
  const isPromotion=(prompt:string)=>prompt.includes('Independently confirm this revision for promotion.');
  const isReview=(prompt:string)=>!isPromotion(prompt)&&prompt.includes('codeQuality')&&prompt.includes('logic');
  const isRepair=(prompt:string)=>!isPromotion(prompt)&&prompt.includes('\n{"candidate":');
  let repairCalls=0;
  const {models,model}=await scriptedModels((users,_signal,choice)=>{
    const prompt=users.at(-1)!;
    histories.push(users);
    seen.push(prompt);
    speed.push(choice.speed);
    const plan=prompt.split('\n').find(line=>line.startsWith('{"lenses":'));
    const branch=prompt.match(/\nBranch (\d+\.\d+) · /)?.[1];
    const code=prompt.includes('Restore the last observation')?'aligned-code':isRepair(prompt)?'actual-code':'incomplete-code';
    return plan?JSON.stringify({briefs:Object.fromEntries(JSON.parse(plan).lenses.map((r:any)=>[r.name,'Examine '+r.name]))}):
      isRepair(prompt)&&(++repairCalls===1||prompt.includes('"researchDirection":"malformed repairs"'))?'{"code":"actual-code"}':
      isGuidance(prompt)?'{"guidance":"Independent signals."}':
      isReview(prompt)&&prompt.includes('"code":"incomplete-code')?reviewReply('The generated function is missing its body.'):
      isReview(prompt)||isPromotion(prompt)?reviewReply():
      prompt.includes('{"summary":"..."}')?'{"summary":"Validation complete"}':
      JSON.stringify({name:'Candidate',hypothesis:'Effect',formula:'x',code:code+(branch?':'+branch:''),
        ...(prompt.includes('"researchDirection":"conflict"')?{evaluationMode:'cross_sectional'}:{})});
  });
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
    assert.equal(seen.filter(isGuidance).length,1);
    assert.equal(seen.filter(isReview).length,2);
    assert.equal(seen.length,7);
    assert.deepEqual(speed,Array(7).fill('priority'));
    const clock={decisionIntervalSeconds:60,maxQuoteAgeSeconds:60};
    const series=await exercise('single',{...clock,evaluationMode:'time_series'});
    assert.deepEqual(series.generations[0].rows[0].revisions.map(r=>r.evaluationMode),['time_series','time_series']);
    const conflict=await exercise('mismatch',{...clock,evaluationMode:'time_series',direction:'conflict'});
    assert.equal(conflict.generations[0].rows[0].failure,'MODEL_FORMAT');
    const malformed=await exercise('malformed',{direction:'malformed repairs'});
    const invalid=malformed.generations[0].rows[0];
    assert.equal(invalid.failure,'MODEL_FORMAT');
    assert.match(invalid.detail,/after 1 format corrections within the candidate repair limit/);
    const cross=await exercise('cross',{...clock,evaluationMode:'cross_sectional'});
    assert.equal(cross.error,'NO_RESEARCH_LABELS');
    assert.deepEqual(scoredModes,[undefined,'time_series']);
    const beforeSwarm=seen.length;
    const swarm=await exercise('swarm',{...clock,evaluationMode:'time_series',leadPlanning:true,
      rules:{...paper,initial:2,children:2,parallel:2,generations:1}},scoreStarted.promise);
    assert.equal(swarm.status,'completed',swarm.error);
    assert.equal(swarm.stopReason,'limit');
    assert.equal(swarm.walkForward,undefined);
    const [first,second]=swarm.generations;
    assert.ok(first.lead.sessionId);
    assert.equal(second.lead.sessionId,first.lead.sessionId);
    const sessions=[first.lead.sessionId];
    for(const gen of [first,second])for(const row of gen.rows){
      assert.equal(row.brief,gen.lead.briefs[row.role]);
      assert.ok(row.sessions.miner&&row.sessions.reviewer);
      sessions.push(row.sessions.miner,row.sessions.reviewer);
      if(gen.elites.includes(row.id)){
        assert.equal(row.promotion.status,'confirmed');
        assert.ok(row.promotion.sessionId);
        sessions.push(row.promotion.sessionId);
      }
      assert.equal(row.revisions[0].operator,gen===first?'factor-seed':'factor-mutate');
      for(const [i,repair] of row.revisions.slice(1).entries()){
        assert.equal(repair.operator,'factor-repair');
        assert.deepEqual(repair.parentRevisionIds,[row.revisions[i].revisionId]);
      }
      assert.equal(row.reviews[0].revisionId,row.revisions[0].revisionId);
    }
    assert.equal(new Set(sessions).size,sessions.length);
    assert.equal(seen.slice(beforeSwarm).filter(isGuidance).length,0);
    const confirmations=histories.filter(turns=>isPromotion(turns.at(-1)!));
    assert.equal(confirmations.length,2,'Each promoted parent/elite is confirmed once');
    assert.ok(confirmations.every(turns=>turns.length===1),'A confirmation starts a fresh reviewer conversation');
    assert.deepEqual(second.rows[0].revisions[0].parentRevisionIds,[first.rows[1].revisions[1].revisionId]);
    const lead=histories.findLast(turns=>turns[0].includes('\n{"lenses":'));
    assert.equal(lead?.length,4);
    assert.ok(lead[2].includes('Validation complete')&&lead[2].includes('The generated function is missing its body.'));
    const branchHistory=(stage:(prompt:string)=>boolean)=>histories.findLast(turns=>turns.at(-1)!.includes('Branch 0.0 ·')&&stage(turns.at(-1)!))!;
    const miner=branchHistory(isRepair), reviewer=branchHistory(isReview);
    assert.ok(miner.some(p=>p.includes('name: factor-seed')));
    assert.equal(miner.filter(p=>p.includes('name: factor-repair')).length,2);
    assert.ok(miner.some(p=>p.includes('The generated function is missing its body.'))&&miner.at(-1)!.includes('Restore the last observation.'));
    assert.ok(first.rows[0].reviews.some(r=>r.stage.includes(':code_quality:'))&&first.rows[0].reviews.some(r=>r.stage.includes(':judge:')));
    assert.ok(reviewer.every(isReview)&&miner.every(p=>!isReview(p)));
    assert.ok([...miner,...reviewer].every(p=>p.includes('Lead brief: '+first.rows[0].brief)&&!p.includes('Branch 0.1 ·')));
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('research profiles reach the provider through discovery, coding, repairs, promotion and resume',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-research-profiles-'));
  const profiles:ResearchProfiles={
    lead:{provider:'openai',model:'gpt-5.2',thinking:'xhigh',speed:'default'},
    research:{provider:'openai-codex',model:'gpt-6.2-astra',thinking:'low',speed:'ultrafast'},
    coder:{provider:'openai',model:'gpt-5.1',thinking:'medium',speed:'priority'},
    reviewer:{provider:'openai',model:'gpt-5.4',thinking:'high',speed:null},
  };
  const initial={name:'Volume',hypothesis:'Volume persists.',formula:'size',rationale:'Large orders may be split.'};
  const revised={...initial,hypothesis:'Relative volume persists.',formula:'size / lag(size)',rationale:'Normalize across regimes.'};
  const secondCodeIssue='The old implementation also drops the warm-up mask.';
  const alignment='Preserve the event index.',logic='Account for changes in typical volume.',runtime='Handle a zero denominator.';
  const calls:{stage:string;role:keyof ResearchProfiles;branch?:string;choice:ModelChoice;session:string;turns:number}[]=[];
  const briefs:unknown[]=[];
  const {models,model}=await scriptedModels((users,_signal,choice,session)=>{
    const prompt=users.at(-1)!,branch=prompt.match(/\nBranch (\d+\.\d+) · /)?.[1];
    function record(role:keyof ResearchProfiles,stage:string,body:string|object){
      calls.push({role,stage,branch,choice,session,turns:users.length});
      return typeof body==='string'?body:JSON.stringify(body);
    }
    const plan=prompt.split('\n').find(line=>line.startsWith('{"lenses":'));
    if(plan)return record('lead','plan',{briefs:Object.fromEntries(JSON.parse(plan).lenses.map(r=>[r.name,'Examine trade size.']))});
    if(prompt.includes('{"summary":"..."}'))return record('lead','feedback',{summary:'The relative signal scored higher.'});
    if(prompt.includes('Independently confirm'))return record('reviewer','promotion',reviewReply());
    if(prompt.includes('Return JSON {"codeQuality"')){
      const row=JSON.parse(prompt.split('\nCandidate: ')[1]);
      return record('reviewer','review',reviewReply(row.code==='misaligned'?alignment:row.code==='aligned'?secondCodeIssue:undefined,row.code==='aligned'?logic:undefined));
    }
    const briefLine=prompt.split('\n').find(line=>line.startsWith('Implementation brief: '));
    if(!briefLine){
      if(prompt.includes(logic)){
        assert.ok(!prompt.includes(secondCodeIssue),'Implementation feedback is not a Research instruction');
        assert.ok(!prompt.includes('"code":"aligned"'),'Research repairs the design, not the old implementation');
        return record('research','revise idea',{...revised,code:'Research must not supply executable code'});
      }
      return record('research','discover',initial);
    }
    const brief=JSON.parse(briefLine.slice('Implementation brief: '.length));
    if(branch==='0.1')briefs.push(brief);
    if(prompt.includes(runtime)||prompt.includes(alignment)){
      assert.match(prompt,/Fix any broken warm-up or abstention mask without\s+changing those intended exclusions/);
      assert.doesNotMatch(prompt,/abstention rule intact/);
      return prompt.includes(runtime)?record('coder','evaluator repair',{code:'finite',inputs:{}}):
        record('coder','code repair',{code:'aligned',inputs:{}});
    }
    if(brief.formula===revised.formula){
      assert.ok(!prompt.includes(logic),'Coder receives the revised brief, not the strategy rejection');
      if(!prompt.includes(runtime))assert.ok(prompt.includes(secondCodeIssue),'The independent implementation issue is not lost');
      return record('coder','implement revised idea',{code:'relative',inputs:{},hypothesis:'Coder cannot redefine the hypothesis.',formula:'0'});
    }
    const code=branch==='0.0'?'baseline':'misaligned';
    const formatRetry=branch==='0.1'&&!prompt.includes('previous reply');
    return record('coder','implement',formatRetry?{}:{code,inputs:{}});
  });
  const scoring=Promise.withResolvers<void>();
  let hold=true;
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Rank by trade size.',prepare:async()=>({rows:20,labelRows:20,columns:['size']}),
    score:async(code,_config,signal)=>{
      if(code==='relative'){
        if(hold){scoring.resolve();await delay(30_000,undefined,{signal});}
        return {failure:'NON_FINITE',detail:runtime};
      }
      return {scores:{quality:code==='baseline'?1:2}};
    },
  });
  let h=await openHarness(dir,extension,models);
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const task=await root.commit(async tx=>{
      await setModelSpeed(tx,root.id,'priority');
      (await tx.doc(Runs,root.id)).runs.roles={id:'roles',profiles,status:'queued',generations:[]};
      return tx.createTask(Run,{id:'roles',profiles,seed:1,leadPlanning:true,rules:{...paper,parallel:1,initial:2,generations:0,repairs:4}},
        {ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const wait=withAbortSignal(AbortSignal.timeout(10_000),ctx);
    await Promise.race([scoring.promise,h.waitForTask(task,wait).then(()=>assert.fail('Expected the revised factor to reach scoring'))]);
    await h.close(ctx);
    hold=false;
    h=await openHarness(dir,extension,models);h.resume();
    await h.waitForTask(task,wait);
    const run=(await h.snapshot(Runs,root.id,ctx))!.runs.roles;
    assert.deepEqual(run.profiles,profiles);
    assert.ok(run.generations[0].rows[1].revisions.slice(-2).every(r=>r.hypothesis===revised.hypothesis&&r.formula===revised.formula));
    assert.equal(run.generations[0].rows[1].promotion.status,'confirmed');
    for(const call of calls)assert.deepEqual(call.choice,profiles[call.role],call.stage);
    const active=calls.filter(call=>call.branch!=='0.0');
    assert.deepEqual(active.map(c=>c.stage),['plan','discover','implement','implement','review','code repair','review',
      'revise idea','implement revised idea','review','evaluator repair','review','promotion','feedback']);
    assert.deepEqual(briefs,[initial,initial,initial,revised,revised]);
    const byRole=Object.groupBy(active.filter(c=>c.stage!=='promotion'),c=>c.role);
    for(const calls of Object.values(byRole))assert.equal(new Set(calls.map(c=>c.session)).size,1);
    const promotion=active.find(c=>c.stage==='promotion')!;
    assert.equal(promotion.turns,1);
    assert.equal(new Set([...Object.values(byRole).map(c=>c[0].session),promotion.session]).size,5);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('infeasible briefs go back to Research and malformed Coder replies do not consume the repair budget',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-feasible-handoff-'));
  const choice:ModelChoice={provider:'openai',model:'gpt-5.2',thinking:'high',speed:null};
  const profiles:ResearchProfiles={lead:choice,research:choice,coder:choice,reviewer:choice};
  const idea={name:'Size',hypothesis:'Large orders cluster.',formula:'size',rationale:'Order splitting.'};
  const replacement={...idea,formula:'lag(size, 1)',hypothesis:'Previous order size predicts persistence.'};
  const reason='No verified independent receipt clock in this catalog.';
  const coded:string[]=[];
  const {models}=await scriptedModels(users=>{
    const prompt=users.at(-1)!,branch=prompt.match(/\nBranch (\d+\.\d+) · /)?.[1];
    const plan=prompt.split('\n').find(line=>line.startsWith('{"lenses":'));
    if(plan)return JSON.stringify({briefs:Object.fromEntries(JSON.parse(plan).lenses.map(r=>[r.name,'Test order size.']))});
    if(prompt.includes('{"summary":"..."}'))return JSON.stringify({summary:'Done.'});
    if(prompt.includes('Independently confirm'))return reviewReply();
    if(prompt.includes('Return JSON {"codeQuality"')){
      const row=JSON.parse(prompt.split('\n').find(line=>line.startsWith('Candidate: '))!.slice('Candidate: '.length));
      return reviewReply(row.code==='broken'?'A code defect.':undefined);
    }
    const brief=prompt.split('\n').find(line=>line.startsWith('Implementation brief: '));
    if(!brief){
      assert.match(prompt,/exact featureColumns/);
      assert.match(prompt,/Do not assume ts_init/);
      return JSON.stringify(prompt.includes(reason)?replacement:idea);
    }
    const design=JSON.parse(brief.slice('Implementation brief: '.length));
    if(branch==='0.0'&&design.formula===idea.formula||branch==='0.2'||
      branch==='0.3'&&prompt.includes('A code defect.'))return JSON.stringify({status:'unsupported',reason});
    if(branch==='0.1'&&prompt.includes('A code defect.')&&!prompt.includes('The previous reply'))
      return JSON.stringify({code:null,inputs:{}});
    const code=branch==='0.1'&&!prompt.includes('A code defect.')||branch==='0.3'&&design.formula===idea.formula?'broken':'valid';
    coded.push(branch+':'+code);
    return JSON.stringify({code,inputs:{fields:['size']}});
  });
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Use native trade size.',
    prepare:async()=>({rows:20,labelRows:20,columns:['size']}),
    score:async code=>{assert.equal(code,'valid');return {scores:{quality:1}};},
  });
  const h=await openHarness(dir,extension,models);
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs.feasibility={id:'feasibility',profiles,status:'queued',generations:[]};
      return tx.createTask(Run,{id:'feasibility',profiles,seed:1,leadPlanning:true,rules:{...paper,initial:4,generations:0,repairs:1}},
        {ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const rows=(await h.snapshot(Runs,root.id,ctx))!.runs.feasibility.generations[0].rows;
    assert.equal(rows[0].revisions[0].formula,replacement.formula);
    assert.equal(rows[1].revisions.at(-1).code,'valid');
    assert.equal(rows[2].failure,'DESIGN_UNSUPPORTED');
    assert.equal(rows[2].detail,reason);
    assert.equal(rows[2].revisions.length,0);
    assert.equal(rows[3].revisions.at(-1).formula,replacement.formula);
    assert.match(rows[3].revisions.at(-1).stage,/:logic_improvement:/);
    assert.deepEqual(coded.sort(),['0.0:valid','0.1:broken','0.1:valid','0.3:broken','0.3:valid']);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('a saved run in a paused validation fold finishes on resume and preserves scored folds',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-legacy-fold-'));
  const id='legacy',runDir=join(dir,id);
  await mkdir(join(runDir,'walk-forward'),{recursive:true});
  await writeFile(join(runDir,'walk-forward','manifest.json'),'{}');
  await writeFile(join(runDir,'features.parquet'),'snapshot');
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>assert.fail('Unexpected preparation or score')});
  const legacy=defineTask<any,any,any>({
    ...Run.definition,version:1,initial:()=>({phase:'walkForward',stopReason:'plateau',train:[]}),
    phases:{walkForward:async(task,api,ctx)=>api.commit(()=>({status:'sleeping',checkpoint:task.state.checkpoint,
      signals:[Resume.key('generation:fold-1')]}),ctx)},
  });
  const report={folds:[{selected:'0.1',test:{scores:{quality:0.5}}}],scoredFolds:1,meanTestScores:{quality:0.5}};
  let h=await openHarness(dir,{...extension,tasks:[legacy]});
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,status:'paused',pause:true,waitingFor:'fold-1',generations:[],walkForward:report};
      return tx.createTask(legacy,{id,walkForwardFolds:3},{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await t.waitFor(async()=>assert.equal((await h.commit(tx=>tx.task(task),ctx))?.state.status,'sleeping'),{timeout:5_000});
    await h.close(ctx);
    h=await openHarness(dir,extension);
    const reopened=await h.root(ctx);
    await reopened.commit(async tx=>{
      const run=(await tx.doc(Runs,reopened.id)).runs[id];
      await tx.signal(task,Resume,`generation:${run.waitingFor}`,{action:'resume'});
      run.pause=false;run.status='running';
    },ctx);
    h.resume();
    const done=await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(5_000),ctx));
    assert.equal(done.state.outcome.status,'completed');
    assert.equal(done.input.leadPlanning,true);
    assert.equal('walkForwardFolds' in done.input,false);
    const run=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(run.status,'completed');
    assert.equal(run.stopReason,'plateau');
    assert.equal(run.waitingFor,undefined);
    assert.deepEqual(run.walkForward,report);
    assert.equal(run.shadow,undefined);
    assert.deepEqual(await readdir(runDir),[]);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('restoring default scheduling refills every remaining slot and clears the score cap durably',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'az-live-parallel-'));
  const first=Promise.withResolvers<void>(),scores=new Map<string,number>(),caps=new Map<string,number|undefined>();
  let hold=true;
  const {Run,extension}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Preserve source alignment.',
    prepare:async()=>({rows:20,labelRows:20,columns:['price']}),
    score:async(code,config,signal)=>{
      caps.set(code,config.rules.parallel);
      scores.set(code,1+(scores.get(code)??0));
      if(hold){
        if(code==='0.0')await first.promise;
        else await delay(30_000,undefined,{signal});
      }
      return {scores:{quality:0.8}};
    }
  },async(_a,_c,request)=>{
    if(request.startsWith('feedback:'))return '{"summary":"done"}';
    if(request.endsWith(':guidance'))return '{"guidance":"same index"}';
    if(request.includes(':review:')||request.endsWith(':promotion'))return reviewReply();
    const code=request.split(':')[0];
    return JSON.stringify({name:code,hypothesis:'Price drives the result.',formula:'price',code});
  });
  let h=await openHarness(dir,extension);
  try{
    const root=await h.root(ctx),id='live-parallel';
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,status:'queued',generations:[]};
      return tx.createTask(Run,{id,seed:1,rules:{...paper,initial:10,generations:0,parallel:1}},{ownership:{kind:'conversation'}});
    },ctx);
    const candidates=async()=>(await h.commit(tx=>tx.scanTasks({kind:'alphazonai.candidate'},20),ctx)).items;
    const run=async()=>(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    const until=async(condition:()=>boolean|Promise<boolean>)=>{
      for(let i=0;i<300;i++){if(await condition())return;await delay(10);}
      assert.fail('candidate slots did not refill');
    };
    h.resume();
    await until(()=>scores.has('0.0'));
    const [original]=await candidates();
    assert.equal(original.input.id,'0.0');
    for(const invalid of [0,-1,1.5,'8',undefined])
      await assert.rejects(root.commit(tx=>setRunParallel(tx,root.id,id,invalid as number),ctx),/BAD_REQUEST/);
    assert.equal(await root.commit(tx=>setRunParallel(tx,root.id,id,8),ctx),true);
    assert.equal((await run()).parallelOverride,8);
    assert.equal(await root.commit(tx=>setRunParallel(tx,root.id,id,null),ctx),true);
    assert.equal((await run()).parallelOverride,null);
    assert.equal((await candidates()).length,1);
    first.resolve();
    await until(async()=>Object.keys((await run()).progress.active).length===9&&scores.size===10);
    const running=await candidates();
    assert.equal(running.length,10);
    assert.equal(caps.get('0.0'),1);
    assert.ok([...caps].filter(([id])=>id!=='0.0').every(([,cap])=>cap===undefined));
    assert.equal(running[0].id,original.id);
    assert.equal(running[0].state.status,'terminal');
    assert.equal(scores.get('0.0'),1);
    await h.close(ctx);
    hold=false;
    h=await openHarness(dir,extension);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(8_000),ctx));
    const settled=await run();
    assert.equal(settled.status,'completed');
    assert.equal(settled.parallelOverride,null);
    assert.equal(settled.generations[0].rows.length,10);
    assert.equal(scores.get('0.0'),1);
    assert.equal((await candidates())[0].id,original.id);
    assert.deepEqual(settled.generations[0].rows[0].scores,{quality:0.8});
    assert.equal(await (await h.root(ctx)).commit(tx=>setRunParallel(tx,root.id,id,2),ctx),false);
  }finally{first.resolve();await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

test('only Lead owns a durable public search with the exact query and audit result',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-lead-search-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const query='("price reversal" OR liquidity)  language:Python in:description',broader='liquidity';
  const fetched:string[]=[], leak:string[]=[];
  t.mock.method(globalThis,'fetch',async (input:string)=>{
    const u=new URL(input);
    assert.equal(u.origin,'https://api.github.com');
    if(u.pathname==='/search/repositories'){
      const q=u.searchParams.get('q')!;fetched.push(q);
      return Response.json({items:q===query?[]:[{full_name:'lab/liquidity',description:'Liquidity shocks and their effect on returns.',default_branch:'main'}]});
    }
    return new Response('',{status:403});
  });
  const {models,model}=await scriptedModels((users,_signal,_choice,_session,transcript)=>{
    const prompt=users.at(-1)??'';
    const enabled=new Set<string>();
    for(const m of transcript.messages){
      for(const tool of m.toolsAdded??[])enabled.add(tool.name);
      for(const tool of m.toolsRemoved??[])enabled.delete(tool.name);
    }
    const hasSearch=enabled.has('search_public_research');
    if(prompt.includes('Give each lens')){
      assert.equal(hasSearch,true);
      assert.match(prompt,/Native reference for Lead/);
      const results=transcript.messages.filter((m:any)=>m.role==='toolResult').map((m:any)=>JSON.parse(m.content[0].text));
      if(!results.length)return {id:'initial',name:'search_public_research',arguments:{provider:'github',query}};
      if(results.length===1){assert.equal(results[0].status,'no_match');return {id:'broader',name:'search_public_research',arguments:{provider:'github',query:broader}};}
      assert.equal(results[1].status,'matched');
      assert.equal(results[1].results[0].url,'https://github.com/lab/liquidity');
      const content=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
      return JSON.stringify({briefs:Object.fromEntries(content.lenses.map((lens:any)=>[lens.name,'Test liquidity shocks.']))});
    }
    if(hasSearch)leak.push(prompt.slice(0,80));
    if(prompt.includes('Assess both criteria'))return reviewReply();
    if(prompt.includes('summary'))return '{"summary":"Done."}';
    return '{"name":"Own return","hypothesis":"Reversal","formula":"close change","code":"def factor(df):\\n    return df.price","evaluationMode":"time_series"}';
  });
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Write a factor.',operatorContract:'Native reference for Lead',prepare:async()=>({rows:20,columns:['price'],labelRows:20}),
    score:async()=>({scores:{quality:1}}),
  });
  const h=await openHarness(dir,extension,models);
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const id='live-search',input={id,seed:1,direction:'Never use this introductory sentence as a search query.',leadPlanning:true,
      webResearch:true,leadWebSearch:true,factorGuide:1,rules:{...minute,initial:1,generations:0}};
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,input,status:'queued',generations:[]};
      return tx.createTask(Run,input,{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(12_000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed',report.error);
    assert.deepEqual(fetched,[query,broader]);
    assert.deepEqual(leak,[]);
    assert.deepEqual(report.webSearches.map(({provider,query,found})=>[provider,query,found]),[['github',query,0],['github',broader,1]]);
    assert.equal(report.webSearches[0].error,undefined);
    assert.ok(report.factorLibrary.skipped.some((r:any)=>r.provenance.some((s:any)=>s.location==='https://github.com/lab/liquidity')));
  }finally{await h.close(ctx);}
});

test('split-role Research searches exact public terms, persists provenance per candidate and reuses it after a restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-miner-search-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const choice:ModelChoice={provider:'openai',model:'gpt-5.4',thinking:'high',speed:null};
  const profiles:ResearchProfiles={lead:choice,research:choice,coder:choice,reviewer:choice};
  const query='("spread reversal" OR liquidity)  language:Python in:description';
  const repairQuery='spread reversal conditional on prior activity', designIssue='Condition the effect on prior activity.';
  const fetched:string[]=[], unexpected:string[]=[];
  t.mock.method(globalThis,'fetch',async (input:string,options?:RequestInit)=>{
    const u=new URL(input);
    assert.equal(u.origin,'https://api.github.com');
    assert.equal(options?.credentials,'omit');
    if(u.pathname==='/search/repositories'){
      const q=u.searchParams.get('q')!;fetched.push(q);
      if(q===repairQuery)return Response.json({items:[]});
      await delay(40);
      return Response.json({items:[{full_name:'lab/liquidity',description:'Liquidity shocks and asset returns.',default_branch:'main'}]});
    }
    return Response.json(u.pathname.includes('/commits')?[{sha:'a'.repeat(40)}]:{tree:[]});
  });
  const blocked=Promise.withResolvers<void>(), reached=new Set<string>();
  let hold=true;
  const {models,model}=await scriptedModels(async(users,signal,_choice,_session,transcript)=>{
    const prompt=users.at(-1)??'';
    const enabled=new Set<string>();
    for(const m of transcript.messages){
      for(const tool of m.toolsAdded??[])enabled.add(tool.name);
      for(const tool of m.toolsRemoved??[])enabled.delete(tool.name);
    }
    const hasSearch=enabled.has('search_public_research');
    if(prompt.includes('Give each lens')){
      assert.equal(hasSearch,true);
      assert.doesNotMatch(prompt,/New operator contract/);
      const content=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
      return JSON.stringify({briefs:Object.fromEntries(content.lenses.map((lens:any)=>[lens.name,'Test liquidity shocks.']))});
    }
    if(!prompt.includes('Use search_public_research when public work can')){
      if(hasSearch)unexpected.push(prompt);
      if(prompt.includes('Implementation brief:')){
        assert.doesNotMatch(prompt,/New operator contract/);
        assert.match(prompt,/Original contract/);
        const code=prompt.includes('Branch 0.1')&&!prompt.includes('Conditional liquidity')?'needs-redesign':'test-code';
        return JSON.stringify({code,inputs:{fields:['price']}});
      }
      if(prompt.includes('Assess both criteria'))return reviewReply(undefined,prompt.includes('needs-redesign')?designIssue:undefined);
      if(prompt.includes('summary'))return '{"summary":"Done."}';
      assert.fail('Unexpected role.');
    }
    assert.equal(hasSearch,true);
    const results=transcript.messages.filter((m:any)=>m.role==='toolResult').map((m:any)=>JSON.parse(m.content[0].text));
    if(prompt.includes(designIssue)){
      if(!results.some((r:any)=>r.query===repairQuery))
        return {id:'repair-search',name:'search_public_research',arguments:{provider:'github',query:repairQuery}};
      assert.equal(results.find((r:any)=>r.query===repairQuery).status,'no_match');
      return '{"name":"Conditional liquidity","hypothesis":"Liquidity shocks persist only after active periods.","formula":"price","rationale":"Activity changes order-splitting persistence."}';
    }
    if(!results.length)return {id:'private',name:'search_public_research',arguments:{provider:'github',query:'test /home/user/private-token'}};
    if(results.length===1){
      assert.equal(results[0].status,'rejected');
      return {id:'search',name:'search_public_research',arguments:{provider:'github',query}};
    }
    assert.equal(results[1].query,query);
    assert.equal(results[1].results[0].url,'https://github.com/lab/liquidity');
    if(hold){
      reached.add(prompt.match(/\nBranch (\d+\.\d+) · /)![1]);
      if(reached.size===2)blocked.resolve();
      await delay(30_000,undefined,{signal});
    }
    if(results.length===2)return {id:'same-search',name:'search_public_research',arguments:{provider:'github',query}};
    assert.equal(results[2].status,'matched');
    return '{"name":"Volume","hypothesis":"Liquidity shocks persist.","formula":"price","rationale":"Order splitting may drive persistence."}';
  });
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'New operator contract',operatorContract:'New operator contract',replayContract:'Original contract',prepare:async()=>({rows:20,columns:['price'],labelRows:20}),
    score:async()=>({scores:{quality:1}}),
  });
  let h=await openHarness(dir,extension,models);
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const id='miner-public-search',input={id,seed:1,profiles,direction:'Read local conditions, but keep them private.',
      leadPlanning:true,webResearch:true,leadWebSearch:true,rules:{...minute,parallel:2,initial:3,generations:0}};
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs[id]={id,input,profiles,status:'queued',generations:[]};
      return tx.createTask(Run,input,{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    const wait=withAbortSignal(AbortSignal.timeout(12_000),ctx);
    await Promise.race([blocked.promise,h.waitForTask(task,wait).then(()=>assert.fail('Expected Research to find public evidence.'))]);
    assert.deepEqual((await h.snapshot(Runs,root.id,ctx))!.runs[id].researchSearches.map((r:any)=>r.candidateId).sort(),['0.0','0.1']);
    await h.close(ctx);
    hold=false;
    h=await openHarness(dir,extension,models);
    h.resume();
    await h.waitForTask(task,wait);
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[id];
    assert.equal(report.status,'completed',report.error);
    assert.deepEqual(fetched,[query,repairQuery],'Independent Research conversations share exact public results across restart.');
    assert.deepEqual(unexpected,[]);
    assert.equal(report.webSearches,undefined,'Research does not inject comparator definitions into the Lead library.');
    const source=[{name:'lab/liquidity',url:'https://github.com/lab/liquidity',citation:'lab/liquidity @ '+'a'.repeat(40),version:'a'.repeat(40),mechanism:'Liquidity shocks and asset returns.'}];
    assert.deepEqual(report.researchSearches.map((r:any)=>[r.candidateId,r.query,r.found,r.sources]).sort(),
      [['0.0',query,1,source],['0.1',query,1,source],['0.1',repairQuery,0,[]],['0.2',query,1,source]].sort());
    assert.deepEqual(report.generations[0].rows.map((r:any)=>r.scores?.quality),[1,1,1]);
  }finally{await h.close(ctx);}
});

test('new research proves a feasible plan before coding and reviews the accepted design or concrete repair',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-current-design-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const choice:ModelChoice={provider:'openai',model:'gpt-5.2',thinking:'high',speed:null};
  const profiles:ResearchProfiles={lead:choice,research:choice,coder:choice,reviewer:choice};
  const lead='LEAD-ORIGINAL: match controls using exact wall-clock windows.';
  const base={name:'Activity',hypothesis:'Volume change predicts forward returns.',formula:'volume',rationale:'Activity persistence.'};
  const accepted={mode:'time_series',clock:'observations',method:'predictive_association',fields:['volume']};
  const narrower={...base,hypothesis:'Prior volume predicts forward returns.',formula:'lag(volume, 1)'};
  const example='Current volume is zero and earlier volume is unknown: expected deliberate abstention, got missing.';
  const coded:string[]=[];
  let badPlanRejected=false, transferred=false;
  const {models}=await scriptedModels(users=>{
    const prompt=users.at(-1)!;
    const branch=prompt.match(/\nBranch (\d+\.\d+) · /)?.[1];
    const plan=prompt.split('\n').find(line=>line.startsWith('{"lenses":'));
    if(plan)return JSON.stringify({briefs:Object.fromEntries(JSON.parse(plan).lenses.map(r=>[r.name,lead]))});
    if(prompt.includes('{"summary":"..."}'))return JSON.stringify({summary:'Done.'});
    if(prompt.includes('Return JSON {"codeQuality"')){
      assert.ok(!prompt.includes(lead),'Old lead must not be the review target');
      const row=JSON.parse(prompt.split('\n').find(line=>line.startsWith('Candidate: '))!.slice('Candidate: '.length));
      assert.deepEqual(row.evaluationPlan,accepted);
      if(branch==='0.0'&&row.formula===base.formula)return reviewReply(undefined,'Replace the contemporaneous volume hypothesis.');
      if(branch==='0.1'&&row.code==='broken')return JSON.stringify({
        codeQuality:{pass:false,reason:'Missed an observed exclusion.',counterexample:example},
        logic:{pass:true,reason:'The design is testable.'}
      });
      return reviewReply();
    }
    const implementation=prompt.split('\n').find(line=>line.startsWith('Implementation brief: '));
    if(implementation){
      const idea=JSON.parse(implementation.slice('Implementation brief: '.length));
      assert.deepEqual(idea.evaluationPlan,accepted);
      assert.ok(!prompt.includes(lead));
      if(branch==='0.1'&&prompt.includes('Missed an observed exclusion.')){
        assert.ok(prompt.includes(example));
        assert.equal(idea.formula,base.formula);
        transferred=true;
      }
      const code=branch==='0.1'&&!transferred?'broken':'valid';
      coded.push(branch+':'+idea.formula+':'+code);
      return JSON.stringify({code,inputs:{fields:['volume']},evaluationMode:'time_series'});
    }
    if(branch==='0.2')return JSON.stringify({status:'unsupported',reason:'Need a historical benchmark feed.'});
    if(prompt.includes('Replace the contemporaneous volume hypothesis.'))return JSON.stringify({...narrower,evaluationPlan:accepted});
    if(branch==='0.0'){
      if(prompt.includes('Ordinary IC does not measure a matched-control claim.'))badPlanRejected=true;
      if(!badPlanRejected)return JSON.stringify({...base,evaluationPlan:{...accepted,method:'matched_control'}});
    }
    return JSON.stringify({...base,evaluationPlan:accepted});
  });
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Use volume.',operatorContract:'Native operator guide.',
    prepare:async()=>({rows:20,labelRows:20,columns:['volume']}),
    score:async code=>{assert.equal(code,'valid');return {scores:{quality:1}};},
  });
  const h=await openHarness(dir,extension,models);
  try{
    const root=await h.root(ctx);
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs.guide={id:'guide',profiles,status:'queued',generations:[]};
      return tx.createTask(Run,{id:'guide',profiles,factorGuide:1,seed:5,decisionIntervalSeconds:60,
        evaluationMode:'time_series',leadPlanning:true,rules:{...paper,initial:3,generations:0,repairs:1}},
        {ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(12_000),ctx));
    const rows=(await h.snapshot(Runs,root.id,ctx))!.runs.guide.generations[0].rows;
    assert.equal(badPlanRejected,true);
    assert.equal(transferred,true);
    assert.equal(rows[0].revisions.at(-1).formula,narrower.formula);
    assert.equal(rows[1].revisions.at(-1).formula,base.formula);
    assert.match(rows[1].revisions.at(-1).stage,/:code_repair:/);
    assert.equal(rows[2].failure,'DESIGN_UNSUPPORTED');
    assert.equal(rows[2].revisions.length,0);
    assert.deepEqual(coded.sort(),['0.0:lag(volume, 1):valid','0.0:volume:valid','0.1:volume:broken','0.1:volume:valid']);
  }finally{await h.close(ctx);}
});

test('Lead and Research search saved local factors without exposing the tool to implementation or review',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-local-search-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const choice:ModelChoice={provider:'openai',model:'gpt-5.4',thinking:'high',speed:null};
  const profiles:ResearchProfiles={lead:choice,research:choice,coder:choice,reviewer:choice};
  const consulted=new Set<string>(),other=new Set<string>(),id='local-prior:0.0@1';
  const {models,model}=await scriptedModels((users,_signal,_choice,_session,transcript)=>{
    const prompt=users.at(-1)??'';
    const enabled=new Set<string>();
    for(const m of transcript.messages){
      for(const x of m.toolsAdded??[])enabled.add(x.name);
      for(const x of m.toolsRemoved??[])enabled.delete(x.name);
    }
    const lead=prompt.includes('Give each lens'), research=prompt.includes('Use search_local_factors');
    if(lead||research){
      assert.ok(enabled.has('search_local_factors'));
      assert.ok(enabled.has('search_public_research'));
      const results=transcript.messages.filter((m:any)=>m.role==='toolResult').map((m:any)=>JSON.parse(m.content[0].text));
      if(!results.length)return {id:'local-search',name:'search_local_factors',arguments:{query:'liquidity depth'}};
      assert.equal(results[0].source,'local');
      assert.equal(results[0].total,1);
      assert.equal(results[0].results[0].id,id);
      assert.equal(results[0].results[0].validation,'draft');
      if(results.length===1)return {id:'read-local',name:'search_local_factors',arguments:{query:id}};
      assert.equal(results[1].results[0].hypothesis,'Depth recovers after liquidity shocks.');
      assert.deepEqual(results[1].results[0].parentRevisionIds,[]);
      assert.ok(!('code' in results[1].results[0]));
      consulted.add(lead?'lead':'research');
      if(lead){
        const content=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
        return JSON.stringify({briefs:Object.fromEntries(content.lenses.map((lens:any)=>[lens.name,'Test liquidity recovery.']))});
      }
      return '{"name":"Recovery","hypothesis":"Liquidity recovers after depleted depth.","formula":"price","rationale":"Compare the saved depth hypothesis with an alternative market."}';
    }
    assert.ok(!enabled.has('search_local_factors'));
    assert.ok(!enabled.has('search_public_research'));
    if(prompt.includes('Implementation brief:')){other.add('coder');return '{"code":"test-code","inputs":{"fields":["price"]}}';}
    if(prompt.includes('Assess both criteria')){other.add('reviewer');return reviewReply();}
    if(prompt.includes('summary'))return '{"summary":"Done."}';
    assert.fail('Unexpected role.');
  });
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Test factor',prepare:async()=>({rows:20,columns:['price'],labelRows:20}),
    score:async()=>({scores:{quality:1}}),
  });
  const h=await openHarness(dir,extension,models);
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const runId='local-reference',input={id:runId,seed:1,profiles,leadPlanning:true,webResearch:true,leadWebSearch:true,
      localFactorSearch:true,rules:{...minute,initial:1,generations:0}};
    const task=await root.commit(async tx=>{
      const factor={id,name:'Liquidity depth recovery',code:'private-source',hypothesis:'Depth recovers after liquidity shocks.',
        formula:'depth rebound',operator:'discovery',stage:'design',revisionId:'0.0@1',parentRevisionIds:[]};
      await saveLibraryRevision(tx,{...factor,origin:'local',runId:'local-prior',candidateId:'0.0'});
      await saveLibraryRevision(tx,{...factor,id:'public-reference',origin:'public'});
      (await tx.doc(Runs,root.id)).runs[runId]={id:runId,input,profiles,status:'queued',generations:[]};
      return tx.createTask(Run,input,{ownership:{kind:'conversation'}});
    },ctx);
    h.resume();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(12_000),ctx));
    const report=(await h.snapshot(Runs,root.id,ctx))!.runs[runId];
    assert.equal(report.status,'completed',report.error);
    assert.deepEqual([...consulted].sort(),['lead','research']);
    assert.deepEqual([...other].sort(),['coder','reviewer']);
  }finally{await h.close(ctx);}
});

test('shadow task recovers the original lock and a published capture on Pi SQLite',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-shadow-recovery-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const before=Date.parse('2026-01-02T00:00:00Z'),start=before+60_000;
  const interval=15_000;
  const ns=(ms:number)=>String(BigInt(ms)*1_000_000n);
  const id='shadow-recovery', initialDb=join(dir,'original.sqlite'), uninterruptedDb=join(dir,'uninterrupted.sqlite');
  const policy:ShadowPolicy={version:'oriented_quartiles_v1',direction:1,lower:1,upper:3,exit:{kind:'horizon',horizonSeconds:60}};
  const definitions=['incumbent','challenger'].map((name,i)=>({id:name,name,hypothesis:'Volume leads returns.',
    formula:i?'volume':'volume + open',code:'def factor(df):\n    return '+(i?'df.volume':'df.volume + df.open'),
    origin:'local' as const,stage:'design',operator:'factor-seed',revisionId:name,parentRevisionIds:[],
    evaluationMode:'time_series' as const,inputs:{fields:i?['volume']:['volume','open']}}));
  let now=before,firstPublished=false;
  let h:Harness,locked:any,rootId:any,ownerId:any;
  const open=async(path:string,interrupt=false)=>{
    const directory=path+'.captures';
    await mkdir(directory,{recursive:true});
    const Evidence=createShadowTask(Runs,{shadowEvidence:async (request,signal)=>{
      const current=(await h.snapshot(Runs,rootId,ctx))!.runs[id].shadow;
      assert.equal(current.status,'pending_evidence');
      assert.equal(request.evidenceId,current.evidenceId);
      assert.deepEqual(request.members,current.members);
      if(request.operation==='evaluate')return {status:'complete',rows:(await readdir(directory)).length};
      const batch=join(directory,request.captureAtNs);
      try{return JSON.parse(await readFile(batch,'utf8'));}
      catch(error:any){if(error.code!=='ENOENT')throw error;}
      const record={rows:2,observedAtNs:ns(now)};
      await writeFile(batch,JSON.stringify(record),{flag:'wx'});
      if(interrupt){
        firstPublished=true;
        await delay(30_000,undefined,{signal});
      }
      return record;
    }});
    const Parent=defineTask<any,any,null>({
      name:'test.shadow.owner',version:1,initial:()=>({phase:'lock'}),
      phases:{
        lock:(_task,api,ctx)=>api.commit(async tx=>{
          const runs=(await tx.doc(Runs,api.conversationId)).runs;
          const input={runId:id,docId:api.conversationId,ownerId:api.taskId,now:api.now(),
            config:{catalog:dir,start:'2026-01-01',end:ns(start),snapshotId:'discovery-data',
              decisionIntervalSeconds:30,maxQuoteAgeSeconds:30,shadowMinutes:1},
            definitions,selection:{status:'ready' as const,incumbent:{id:'incumbent',policy},challengers:[{id:'challenger',policy}]}};
          const mixed=await lockShadow(tx,Evidence,{...input,
            definitions:[definitions[0],{...definitions[1],evaluationMode:'cross_sectional'}]});
          assert.equal(mixed.status,'failed');
          assert.match(mixed.detail??'',/different evaluation clock/);
          const cohort=await lockShadow(tx,Evidence,input);
          assert.ok('task' in cohort);
          runs[id]={id,status:'running',shadow:cohort};
          return {status:'waiting',checkpoint:{phase:'finish'},on:[cohort.task]};
        },ctx),
        finish:(_task,api,ctx)=>api.commit(()=>({status:'terminal',outcome:{status:'completed',result:null}}),ctx),
      },
    });
    const registry=createRegistry();
    registry.install(defineExtension({name:'test.shadow.recovery',tasks:[Evidence,Parent]}));
    h=await Harness.open(await openNodeSqliteStorage(path),{models:createModels(),registry,now:()=>now},ctx);
    return Parent;
  };
  const snapshot=async()=>(await h.snapshot(Runs,rootId,ctx))!.runs[id]?.shadow;
  try{
    const Parent=await open(initialDb);
    const root=await h.root(ctx);
    rootId=root.id;
    ownerId=await root.commit(tx=>tx.createTask(Parent,{},{ownership:{kind:'conversation'}}),ctx);
    h.resume();
    await t.waitFor(async()=>assert.equal((await snapshot())?.status,'pending_evidence'),{timeout:5000});
    locked=await snapshot();
    assert.equal(locked.window.startNs,ns(start));
    assert.equal(locked.captures,undefined);
    await h.close(ctx);
    await copyFile(initialDb,uninterruptedDb);

    // The first capture file is durable while Pi still has the original checkpoint.
    await open(initialDb,true);
    now=start-interval;
    h.resume();
    await t.waitFor(()=>assert.ok(firstPublished),{timeout:5000});
    assert.deepEqual(await snapshot(),locked);
    await h.close(ctx);

    const collect=async(path:string)=>{
      await open(path);
      assert.deepEqual(await snapshot(),locked);
      for(const [i,time] of [start-interval,start,start+interval,start+2*interval,start+3*interval].entries()){
        now=time;
        h.resume();
        await t.waitFor(async()=>assert.equal((await snapshot()).captures?.batches,i+1),{timeout:5000});
      }
      now=start+60_000;
      h.resume();
      await h.waitForTask(ownerId,withAbortSignal(AbortSignal.timeout(5000),ctx));
      const result=await snapshot();
      assert.equal(result.status,'complete',result.detail);
      assert.equal(result.captures.rows,10);
      assert.equal(result.summary.rows,5);
      await h.close(ctx);
      return result;
    };
    const afterRestart=await collect(initialDb);
    const uninterrupted=await collect(uninterruptedDb);
    assert.deepEqual(afterRestart,uninterrupted);
  }finally{await h?.close(ctx);}
});
