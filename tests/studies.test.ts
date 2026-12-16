import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createAgent} from '../src/agent.ts';
import {listCalls,resolveCall} from '../src/model-log.ts';
import {ctx,Store,withAbortSignal} from '../src/store.ts';
import {createStudyTask,getStudy,listStudies,submitStudy} from '../src/studies.ts';
import {listPapers} from '../src/papers.ts';
import {until} from './workflow-fixture.ts';

const config={offset_ns:0,horizon_ns:1,max_age_ns:1};
const generate=(brief:string)=>({action:'generate',id:randomUUID(),brief,config,query:'market liquidity',researchEnd:'2016-12-01'});
const replay=(...factors:string[])=>({action:'replay',id:randomUUID(),factors,target:'history',
  start:'2016-12-01',end:'2026-12-01',execute:false});
function service(t,generateTurn,receive,search=async()=>[{kind:'paper',text:'excerpt'},{kind:'report',text:'analysis'}]){
  const diagnoses=[],readings=[],actions=[],plans=[];
  async function execute(request){
    const input=JSON.parse(request.prompt);
    const fields=request.outputSchema.required;
    if(!fields.includes('source')){
      const turnId=randomUUID();
      await request.onTurn(turnId);
      const reply=value=>({turnId,retryCount:0,text:JSON.stringify(value)});
      if(fields.includes('plan')){plans.push(input);return reply({plan:'Compare spreads'});}
      if(fields.includes('topic')){
        diagnoses.push(input);
        return reply({action:actions.shift()??'improve',diagnosis:'Check spread drag',topic:'bid ask spread'});
      }
      readings.push(input);
      const notes=input.literature.filter(p=>!p.notes).map(p=>({paperId:p.id,section:'Methods',market:'US stocks',
        costs:'Not stated in excerpt',formula:'x',mechanism:'Test reversal'}));
      return reply({synthesis:'Depth may explain spreads',notes});
    }
    const answer=await generateTurn(request);
    const references=input.literature.map(p=>({paperId:p.id,section:'Methods',application:'Test direction'}));
    return {...answer,text:JSON.stringify({references,hypothesis:'Test a reversal',...JSON.parse(answer.text)})};
  }
  const ask=createAgent(async()=>({
    createThread:async()=>randomUUID(),resumeThread:async()=>{},unsubscribe:async()=>{},reconcile:async()=>null,execute,
  }));
  const target={kind:'local',id:'history',roles:['backtest'],profile:'/history'};
  const settings={python:'python',targets:[target,{...target,id:'remote',kind:'ssh'}]};
  const workers={nautilusSettings:async()=>settings};
  const Study=createStudyTask(workers,ask,receive,search),root=new Store(':memory:',[Study]);
  t.after(()=>root.close());
  const choice=model=>({connection:'chatgpt',model,effort:'low',serviceTier:null});
  const models=async diagnose=>({lead:choice('planner'),research:choice('reader'),coder:choice('writer'),
    diagnostician:diagnose?choice('diagnostic'):undefined});
  const submit=(raw,describe=async()=>undefined)=>submitStudy({root,ctx,raw,settings,models,Study,describe});
  const read=id=>root.commit(tx=>getStudy(tx,id));
  async function finish(raw){
    assert.equal((await submit(raw)).status,202);
    root.resume();
    await root.waitForJob((await read(raw.id)).task,withAbortSignal(AbortSignal.timeout(5000)));
    return read(raw.id);
  }
  return {root,submit,read,finish,target,diagnoses,readings,actions,plans};
}

test('native replays reuse the same source and calendar without another model turn',async t=>{
  const prompts=[],requests=[];
  const app=service(t,async({prompt,outputSchema,onTurn})=>{
    const {brief}=JSON.parse(prompt);
    const turnId=randomUUID();
    await onTurn(turnId);
    prompts.push([brief,outputSchema.required]);
    return {turnId,retryCount:0,text:JSON.stringify({title:brief,source:'source '+brief+'\n'})};
  },async(_settings,target,input)=>{
    requests.push({target,input});
    return {id:input.id};
  });
  const a={...generate('A'),researchEnd:'2016-11-01'},b=generate('B');
  await Promise.all([app.finish(a),app.finish(b)]);
  assert.equal((await app.submit(a)).status,200);
  assert.equal((await app.submit({...a,brief:'changed'})).body.code,'STUDY_ID_CONFLICT');
  const pair=replay(a.id,b.id);
  assert.equal((await app.finish(pair)).status,'completed');
  assert.equal((await app.finish({...replay(a.id),execute:true})).status,'completed');
  assert.deepEqual(prompts.sort(),[['A',['title','source','hypothesis','references']],['B',['title','source','hypothesis','references']]]);
  assert.deepEqual(requests[0],{target:'history',input:{
    id:pair.id,start:'2016-12-01T00:00:00.000Z',end:'2026-12-01T00:00:00.000Z',research_end:'2016-12-01T00:00:00.000Z',
    study:{config,execute:false,factors:[a,b].map(({id,brief})=>({id,title:brief,source:'source '+brief+'\n'}))}}});
  assert.equal(requests[1].input.study.execute,true);
  assert.deepEqual(requests[1].input.study.factors,[requests[0].input.study.factors[0]]);
  assert.ok((await app.root.commit(listStudies)).every(s=>!('source' in s||'brief' in s||'receipt' in s)));

  const c={...generate('C'),config:{...config,offset_ns:1}};
  await app.finish(c);
  assert.equal((await app.submit(replay(a.id,c.id))).body.code,'STUDY_CONFIG_MISMATCH');
  assert.equal((await app.submit(replay(a.id,a.id))).status,400);
  assert.equal((await app.submit(replay(pair.id))).status,409);
  assert.equal((await app.submit({...replay(a.id,b.id),start:'2016-11-30'})).body.code,'STUDY_REPLAY_DATES');
  const earlier={...replay(a.id,b.id),start:'2016-11-30'};
  const historical=await app.finish({...earlier,retrospective:true});
  assert.equal(historical.retrospective,true);
  assert.equal(historical.researchEnd,b.researchEnd);
  assert.equal(requests[2].input.research_end,requests[0].input.research_end);
  assert.equal(requests[2].input.study.retrospective,true);
  assert.equal((await app.submit(earlier)).body.code,'STUDY_ID_CONFLICT');
  assert.equal((await app.submit({...replay(a.id),retrospective:true,end:pair.start})).body.code,'STUDY_REPLAY_DATES');
  assert.equal((await app.submit({...replay(b.id),target:'remote'})).status,404);
  const changed=replay(a.id);
  await app.submit(changed);
  app.target.profile='/other';
  await until(async()=> (await app.read(changed.id)).error==='STRATEGY_TARGET_CHANGED');
  assert.equal(requests.length,3);
});

test('native study turns preserve the independent owner when blocked and on manual resolution',async t=>{
  let attempts=0;
  const {root,read,submit}=service(t,async request=>{
    attempts++;
    await request.onTurn(randomUUID());
    throw Error('disconnected');
  },assert.fail),factor=generate('A');
  await submit(factor);
  root.resume();
  const blocked=()=>until(async()=> (await read(factor.id)).status==='blocked');
  await blocked();
  const call=(await root.commit(tx=>listCalls(tx))).find(c=>c.purpose==='factor');
  assert.deepEqual([call.ownerType,call.purpose,call.ownerId,call.id,attempts],
    ['study','factor',factor.id,(await read(factor.id)).blockedCallId,2]);
  await root.commit(tx=>resolveCall(tx,call.id,'retry'));
  root.resume();
  await blocked();
  await root.commit(tx=>resolveCall(tx,call.id,'fail'));
  root.resume();
  await until(async()=> (await read(factor.id)).status==='failed');
  assert.equal((await read(factor.id)).error,'MODEL_UNANSWERED');
  assert.equal(attempts,3);
});

test('descendants use selected parents and completed native feedback only through the cutoff',async t=>{
  const prompts=[];
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    prompts.push(JSON.parse(prompt));
    return {turnId,retryCount:0,text:JSON.stringify({title:'A',source:'parent code'})};
  },async()=>({metrics:{study:{rank:{askToBid:{rankIC:0.1}}}}}));
  const a=await app.finish(generate('A')),b=await app.finish(generate('B'));
  const r=await app.finish(replay(a.id));
  const child={...generate('C'),parents:[a.id,b.id],feedback:[r.id],researchEnd:r.end};
  assert.equal((await app.submit({...child,researchEnd:a.researchEnd})).body.code,'STUDY_LINEAGE_DATES');
  assert.equal((await app.submit({...child,parents:[b.id]})).body.code,'STUDY_FEEDBACK_INVALID');
  assert.equal((await app.submit({...child,config:{}})).body.code,'STUDY_CONFIG_MISMATCH');
  const descendant=await app.finish(child);
  assert.equal(descendant.generation,2);
  assert.equal(descendant.skill,'factor-crossover');
  assert.equal(prompts[2].parents[0].source,a.source);
  assert.equal(prompts[2].feedback[0].rank.askToBid.rankIC,0.1);
  assert.equal((await app.submit(child)).status,200);
  assert.equal((await app.submit({...child,feedback:undefined})).status,409);
  assert.equal((await app.finish({...generate('D'),parents:[child.id,a.id],researchEnd:r.end})).generation,3);
});

test('automatic research searches before every generation and reuses only earlier receipts',async t=>{
  const prompts=[],requests=[],queries=[];
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    prompts.push(JSON.parse(prompt));
    return {turnId,retryCount:0,text:JSON.stringify({title:'signal',source:'code '+prompts.length})};
  },async(_settings,_target,input)=>{
    requests.push(input);
    return {metrics:{study:{rank:{askToBid:{rankIC:requests.length/10}}}}};
  },async(query,_signal,cutoff)=>{
    queries.push([query,cutoff]);
    return [{kind:'paper',url:query,text:'abstract'},{kind:'report',url:'fed',text:'report'}];
  });
  const request={action:'research',id:randomUUID(),brief:'private',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-31',execute:true};
  assert.equal((await app.submit({...request,query:''})).status,400);
  assert.equal((await app.submit({...request,end:'2016-12-02'})).status,400);
  assert.equal((await app.submit(request,async()=>({error:'STRATEGY_PLAN_INVALID'}))).body.code,'STRATEGY_PLAN_INVALID');
  assert.equal((await app.submit(request,async()=>({dates:['2016-12-02']}))).body.code,'STUDY_RESEARCH_DATES');
  assert.equal(queries.length,0);
  const plan=await app.finish(request);
  assert.equal(plan.status,'completed');
  assert.equal(plan.plan,'Compare spreads');
  const calls=await app.root.commit(tx=>listCalls(tx));
  assert.deepEqual(calls.map(c=>c.model).sort(),['diagnostic','diagnostic','diagnostic','planner','reader','reader','reader','writer','writer','writer']);
  assert.equal((await app.submit(request)).status,200);
  assert.equal(plan.rounds.length,3);
  assert.deepEqual(queries,[['liquidity','2016-12-01'],['liquidity','2016-12-11'],['stock bid ask spread','2016-12-11'],
    ['liquidity','2016-12-21'],['stock bid ask spread','2016-12-21']]);
  assert.deepEqual(app.diagnoses.map(d=>d.feedback[0].id),plan.rounds.map(r=>r.replay));
  assert.equal(app.plans[0].synthesis,'Depth may explain spreads');
  assert.equal(app.diagnoses[2].feedback[0].hypothesis,'Test a reversal');
  assert.equal(plan.diagnosis,'Check spread drag');
  assert.equal(requests.length,5);
  const library=await app.root.commit(listPapers);
  assert.equal(library.length,3);
  assert.ok(library.every(p=>p.notes.mechanism==='Test reversal'));
  assert.deepEqual(library.find(p=>p.kind==='report').factors,plan.rounds.map(r=>r.factor));
  for(const [i,round] of plan.rounds.entries()){
    const factor=await app.read(round.factor),run=await app.read(round.replay);
    assert.equal(factor.operator,i?'improve':'seed');
    assert.equal(factor.skill,'factor-'+factor.operator);
    assert.equal(factor.generation,i+1);
    assert.equal(factor.researchId,plan.id);
    assert.equal(factor.hypothesis,'Test a reversal');
    assert.equal(factor.references.length,i?3:2);
    assert.equal(prompts[i].plan,plan.plan);
    assert.deepEqual(prompts[i].evaluation,{start:run.start,end:run.end});
    assert.equal(prompts[i].synthesis,'Depth may explain spreads');
    assert.ok(prompts[i].literature.every(p=>p.notes&&!p.text));
    assert.equal(app.readings[i].literature.filter(p=>p.text).length,[2,1,0][i]);
    if(i){
      assert.equal(factor.diagnosis,'Check spread drag');
      assert.equal(prompts[i].followupQuery,'stock bid ask spread');
      assert.ok(prompts[i].literature.some(p=>p.notes&&!p.text));
    }
    const candidate=requests.find(r=>r.id===run.id);
    assert.equal(candidate.study.factors[0].source,factor.source);
    if(i){
      const baseline=requests.find(r=>r.id===round.baselineReplay);
      assert.equal(baseline.study.factors[0].source,'code '+i);
      assert.equal(candidate.start,baseline.start);
      assert.equal(candidate.end,baseline.end);
      assert.ok(round.comparison);
    }
    assert.equal(requests[i].study.execute,true);
    assert.equal(run.status,'completed');
    if(i){
      assert.equal(prompts[i].parents[0].source,'code '+i);
      assert.equal(prompts[i].feedback[0].rank.askToBid.rankIC,(i===1?1:2)/10);
      assert.equal(prompts[i].feedback[0].end,run.start);
    }
  }
});

test('missing literature stops the workflow before calling the model or receiver',async t=>{
  const app=service(t,assert.fail,assert.fail,async()=>{throw Error('STUDY_LITERATURE_UNAVAILABLE');});
  const item=await app.finish({action:'research',id:randomUUID(),brief:'private',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-31',execute:false});
  assert.equal(item.error,'STUDY_LITERATURE_UNAVAILABLE');
  assert.equal((await app.root.getJob(item.task)).state.outcome.status,'failed');
  assert.equal(item.rounds.length,1);
  assert.equal((await app.read(item.rounds[0].factor)).error,item.error);
});

test('a blocked research turn resumes the same factor and reuses its saved literature',async t=>{
  let searches=0,attempts=0;
  const app=service(t,async({onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    if(++attempts<=2)throw Error('disconnected');
    return {turnId,retryCount:0,text:JSON.stringify({title:'signal',source:'code'})};
  },async()=>({metrics:{study:{rank:{}}}}),async()=>{
    searches++;
    return [{kind:'paper'},{kind:'report'}];
  });
  const id=randomUUID();
  await app.submit({action:'research',id,brief:'private',query:'liquidity',config,generations:2,
    target:'history',start:'2016-12-01',end:'2016-12-31',execute:false});
  app.root.resume();
  await until(async()=> (await app.read(id)).status==='blocked');
  const plan=await app.read(id);
  assert.equal((await app.read(plan.rounds[0].factor)).blockedCallId,plan.blockedCallId);
  await app.root.commit(tx=>resolveCall(tx,plan.blockedCallId,'retry'));
  app.root.resume();
  await until(async()=> (await app.read(id)).status==='completed');
  assert.equal((await app.read(id)).rounds[0].factor,plan.rounds[0].factor);
  assert.equal(searches,3);
});

test("trusted imports are ready without a model and replay the exact source",async t=>{
  const requests=[];
  const app=service(t,assert.fail,async(_settings,_target,input)=>{
    requests.push(input);
    return {id:input.id};
  },assert.fail);
  const factor={action:"import",id:randomUUID(),title:" Manual signal ",source:"class Signal: pass\n",config,researchEnd:"2016-12-01"};
  assert.deepEqual(await app.submit(factor),{status:201,body:{id:factor.id,status:"ready"}});
  const ready=await app.read(factor.id);
  assert.equal(ready.task,undefined);
  assert.equal(ready.title,"Manual signal");
  assert.equal(ready.source,factor.source);
  assert.equal((await app.submit({...factor,title:"Manual signal"})).status,200);
  assert.equal((await app.submit({...factor,source:factor.source+"\n"})).body.code,"STUDY_ID_CONFLICT");
  assert.equal((await app.submit({...factor,id:randomUUID(),source:"\n"})).status,400);
  assert.equal((await app.submit({...factor,id:randomUUID(),source:"€".repeat(90000)})).status,400);
  assert.equal((await app.submit({...replay(factor.id),start:"2016-11-30"})).body.code,"STUDY_REPLAY_DATES");
  assert.equal((await app.finish(replay(factor.id))).status,"completed");
  assert.deepEqual(requests[0].study,{config,execute:false,factors:[{id:factor.id,title:"Manual signal",source:factor.source}]});
  assert.deepEqual(await app.root.commit(tx=>listCalls(tx)),[]);
});

test('missing supplemental sources keep the baseline and invalid citations cannot create factor links',async t=>{
  const app=service(t,async({onTurn,prompt})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    const {brief}=JSON.parse(prompt);
    return {turnId,retryCount:0,text:JSON.stringify({title:brief,source:'code',
      ...(brief==='bad'?{references:[{paperId:'unknown',section:'1',application:'test'}]}:{})})};
  },async()=>({metrics:{study:{rank:{}}}}),async query=>{
    if(query==='stock bid ask spread')throw Error('STUDY_LITERATURE_UNAVAILABLE');
    return [{kind:'paper',text:'paper'},{kind:'report',text:'report'}];
  });
  const a=await app.finish(generate('a')),r=await app.finish(replay(a.id));
  const b=await app.finish({...generate('b'),parents:[a.id],feedback:[r.id],researchEnd:r.end});
  assert.equal(b.status,'ready');
  assert.equal(b.followupError,'STUDY_LITERATURE_UNAVAILABLE');
  const bad=await app.finish(generate('bad'));
  assert.equal(bad.error,'STUDY_REFERENCE_INVALID');
  for(const paper of await app.root.commit(listPapers))assert.deepEqual(paper.factors,[a.id,b.id]);
});


test('factor repair reuses reading and plan, then an early stop keeps completed receipts',async t=>{
  const inputs=[];
  const app=service(t,async({onTurn,prompt})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    inputs.push(JSON.parse(prompt));
    return {turnId,retryCount:0,text:JSON.stringify({title:'factor',source:'code '+inputs.length})};
  },async(_settings,_target,input)=>{
    if(input.study.factors[0].source==='code 1')throw Object.assign(Error('STRATEGY_FACTOR_ERROR'),
      {detail:{index:0,line:6,type:'AttributeError',field:'date'}});
    return {metrics:{study:{rank:{}}}};
  });
  app.actions.push('stop');
  const result=await app.finish({action:'research',id:randomUUID(),brief:'private',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-31',execute:false});
  assert.equal(result.status,'completed');
  assert.equal(result.rounds.length,1);
  const corrected=await app.read(result.rounds[0].factor);
  assert.equal((await app.read(corrected.repairOf)).source,'code 1');
  assert.equal((await app.read(corrected.failedReplay)).status,'failed');
  assert.equal(inputs[1].repair.error.field,'date');
  assert.equal(app.readings.length,1);
  assert.equal(app.plans.length,1);
});

test('fixed rounds honor retained baseline',async t=>{
  let n=0;
  const app=service(t,async({onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    return {turnId,retryCount:0,text:JSON.stringify({title:'factor',source:'code '+(++n)})};
  },async()=>({metrics:{study:{rank:{}}}}));
  app.actions.push('stop','keep','stop');
  const result=await app.finish({action:'research',id:randomUUID(),brief:'private',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-31',fixedGenerations:true,execute:false});
  assert.equal(result.rounds.length,3);
  assert.deepEqual((await app.read(result.rounds[2].baselineReplay)).factors,[result.rounds[0].factor]);
  assert.deepEqual((await app.read(result.rounds[2].factor)).parents,[result.rounds[0].factor]);
});
