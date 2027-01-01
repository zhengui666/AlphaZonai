import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createAgent} from '../src/agent.ts';
import {listCalls,reserveCall,resolveCall} from '../src/model-log.ts';
import {allowReauth,modelRoutes} from '../src/model-routes.ts';
import {ctx,Store,withAbortSignal} from '../src/store.ts';
import {createStudyTask,getStudy,listStudies,submitStudy} from '../src/studies.ts';
import {listPapers} from '../src/papers.ts';
import {basisSummary,studyIndex} from '../src/study-basis.ts';
import {until} from './workflow-fixture.ts';
import {measurePromptCache} from './bench-prompt-cache.mjs';

const config={offset_ns:0,horizon_ns:1,max_age_ns:1};
const generate=(brief:string)=>({action:'generate',id:randomUUID(),brief,config,query:'market liquidity',researchEnd:'2016-12-01'});
const replay=(...factors:string[])=>({action:'replay',id:randomUUID(),factors,target:'history',
  start:'2016-12-01',end:'2026-12-01',execute:false});
function service(t,generateTurn,receive,search=async()=>[{kind:'paper',text:'excerpt'},{kind:'report',text:'analysis'}],
  reconcile=async()=>null){
  const diagnoses=[],readings=[],actions=[],plans=[],next=[],inspect=[];
  async function execute(request){
    const input=JSON.parse(request.prompt);
    const fields=request.outputSchema.required;
    if(!fields.includes('source')){
      const turnId=randomUUID();
      await request.onTurn(turnId);
      const reply=value=>({turnId,retryCount:0,text:JSON.stringify(value)});
      if(fields.includes("hypotheses"))return reply({hypotheses:Array.from({length:input.count},(_,i)=>"test "+i)});
      if(fields.includes("outcome"))return reply({outcome:'insufficient',reason:'small sample'});
      if(fields.includes("selected"))return reply({selected:0,reason:"full basket"});
      if(fields.includes('plan')){plans.push(input);return reply({plan:'Compare spreads',next:fields.includes('next')?next.shift()??'generate':undefined});}
      if(fields.includes('topic')){
        diagnoses.push(input);
        const action=fields.includes('action')?actions.shift()??'improve':undefined;
        return reply({action,diagnosis:'Check spread drag',topic:'bid ask spread',inspect:fields.includes('inspect')?inspect.shift()??'none':undefined});
      }
      readings.push(input);
      assert.ok(fields.includes('relevance'));
      const notes=input.literature.filter(p=>!p.notes).map(()=>({section:'Methods',market:'US stocks',
        costs:'Not stated in excerpt',formula:'x',mechanism:'Test reversal'}));
      return reply({synthesis:'Depth may explain spreads',relevance:input.literature.map(p=>p.kind),notes});
    }
    const answer=await generateTurn(request);
    if(input.repair){
      assert.deepEqual(fields,['source']);
      return answer;
    }
    const references=input.literature.map(()=>({section:'Methods',application:'Test direction'}));
    return {...answer,text:JSON.stringify({references,hypothesis:'Test a reversal',...JSON.parse(answer.text)})};
  }
  const ask=createAgent(async()=>({
    createThread:async()=>randomUUID(),resumeThread:async()=>{},unsubscribe:async()=>{},reconcile,execute,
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
  async function finish(raw,describe?){
    assert.equal((await submit(raw,describe)).status,202);
    root.resume();
    await root.waitForJob((await read(raw.id)).task,withAbortSignal(AbortSignal.timeout(5000)));
    return read(raw.id);
  }
  return {root,submit,read,finish,target,diagnoses,readings,actions,plans,next,inspect};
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

test('a history timeout retries the original turn lookup without resending',async t=>{
  const sent=[],reads=[],turnId=randomUUID();
  const app=service(t,async request=>{
    sent.push([request.threadId,request.attemptId,turnId]);
    await request.onTurn(turnId);
    throw Error('disconnected');
  },assert.fail,undefined,async(thread,attempt,turn)=>{
    reads.push([thread,attempt,turn]);
    if(reads.length===1)throw Error('Codex thread/items/list timeout');
    return {turnId,retryCount:0,text:JSON.stringify({title:'Recovered',source:'code',hypothesis:'Reversal',
      references:[{section:'Methods',application:'Check reversal'},null]})};
  });
  const factor=await app.finish(generate('A'));
  assert.equal(sent.length,1);
  assert.deepEqual(reads,[sent[0],sent[0]]);
  assert.equal(factor.title,'Recovered');
});

test('a manual definition can see the target contract without scheduling any replay',async t=>{
  let context;
  const app=service(t,async({prompt,onTurn})=>{
    context=JSON.parse(prompt);
    const turnId=randomUUID();
    await onTurn(turnId);
    return {turnId,retryCount:0,text:JSON.stringify({title:'Volume',source:'code'})};
  },assert.fail);
  const raw={...generate('A'),target:'history',execute:true};
  for(const summary of [{inputs:['TradeTick']},{inputs:['QuoteTick'],observationOnly:true}])
    assert.equal((await app.submit(raw,async()=>summary)).body.code,'STRATEGY_PLAN_INVALID');
  const environment={inputs:['QuoteTick','Bar'],barSpecs:['1-SECOND-LAST-EXTERNAL']};
  const x=await app.finish(raw,async()=>({...environment,nameCount:300,revision:'local',dates:['2019-01-03']}));
  assert.equal(x.status,'ready');
  for(const prompt of [app.plans[0],context]){
    assert.deepEqual(prompt.environment,environment);
    assert.equal(prompt.execute,true);
    assert.equal(prompt.development,undefined);
  }
  assert.equal((await app.submit(raw,async()=>({inputs:['TradeTick']}))).status,200);
  assert.equal((await app.submit({...raw,target:undefined})).body.code,'STUDY_ID_CONFLICT');
});

test('descendants use selected parents and completed native feedback only through the cutoff',async t=>{
  const prompts=[];
  const events=Array.from({length:500},(_,at)=>({at,observed:[at]}));
  const bySymbol=Object.fromEntries(Array.from({length:9},(_,i)=>['s'+i,i===1
    ?{measuredObservations:0}:{netChange:i===0?null:i,measuredObservations:i}]));
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    prompts.push(JSON.parse(prompt));
    return {turnId,retryCount:0,text:JSON.stringify({title:'A',source:'parent code'})};
  },async()=>({nautilus:'current',metrics:{study:{factor:{events,bySymbol},rank:{askToBid:{rankIC:0.1},midpoint:{rankIC:0.9},
    examples:[{marks:[{midpoint:12,askToBid:-0.01}]}]},icSamples:{midpoint:{}},costs:{pnl:{midpoint:"15",net:"-2"}}}}}));
  const a=await app.finish(generate('A')),b=await app.finish(generate('B'));
  const r=await app.finish(replay(a.id));
  const child={...generate('C'),parents:[a.id,b.id],feedback:[r.id],researchEnd:r.end};
  assert.equal((await app.submit({...child,researchEnd:a.researchEnd})).body.code,'STUDY_LINEAGE_DATES');
  assert.equal((await app.submit({...child,parents:[b.id]})).body.code,'STUDY_FEEDBACK_INVALID');
  assert.equal((await app.submit({...child,config:{}})).body.code,'STUDY_CONFIG_MISMATCH');
  const descendant=await app.finish(child);
  assert.equal(descendant.generation,2);
  assert.equal(descendant.skill,'factor-crossover');
  assert.deepEqual(descendant.parents,[a.id,b.id]);
  assert.deepEqual(descendant.feedback,[r.id]);
  for(const input of [app.diagnoses[0],prompts[2]]){
    assert.deepEqual(input.feedback[0].factor.events,{rowCount:events.length,firstRows:events.slice(0,3)});
    const table=input.feedback[0].factor.bySymbol;
    assert.deepEqual(table.columns,['netChange','measuredObservations']);
    assert.deepEqual(table.byKey.s0,[null,0]);
    assert.deepEqual(table.byKey.s1,[[],0]);
    assert.deepEqual(table.byKey.s8,[8,8]);
    assert.deepEqual(input.feedback[0].parentIndices,[0]);
    assert.equal(input.feedback[0].nautilus,'current');
    assert.equal(input.feedback[0].factorCount,1);
    for(const id of [a.id,b.id,r.id])assert.ok(!JSON.stringify(input).includes(id));
  }
  assert.equal(prompts[2].parents[0].source,a.source);
  assert.equal((await app.read(r.id)).receipt.metrics.study.factor.events.length,events.length);
  assert.deepEqual((await app.read(r.id)).receipt.metrics.study.factor.bySymbol,bySymbol);
  assert.equal(prompts[2].feedback[0].rank.askToBid.rankIC,0.1);
  assert.doesNotMatch(JSON.stringify(prompts[2].feedback),/midpoint/);
  assert.equal(prompts[2].feedback[0].costs.pnl.net,'-2');
  assert.equal((await app.submit(child)).status,200);
  assert.equal((await app.submit({...child,feedback:undefined})).status,409);
  assert.equal((await app.finish({...generate('D'),parents:[child.id,a.id],researchEnd:r.end})).generation,3);
});

test('automatic research searches before every generation and reuses only earlier receipts',async t=>{
  const prompts=[],requests=[],queries=[];
  const observations=Array.from({length:12},(_,i)=>({day:i,score:i===0?null:i-1}));
  const partial=[...observations,{day:12}];
  const icSamples={askToBid:{utcDays:1,firstAtNs:'1',lastAtNs:'2',firstHorizonNs:'1',pricedPairs:6}};
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    prompts.push(JSON.parse(prompt));
    return {turnId,retryCount:0,text:JSON.stringify({title:'signal',source:'code '+prompts.length})};
  },async(_settings,_target,input)=>{
    requests.push(input);
    return {metrics:{study:{rank:{askToBid:{rankIC:requests.length/10}},icSamples,factor:{observations,partial}}}};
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
  const plan=await app.finish(request,async()=>({dates:['2016-12-01','2016-12-11','2016-12-21'],revision:'file-123',inputs:['quotes']}));
  assert.deepEqual(app.plans[0].environment,{inputs:['quotes']});
  assert.deepEqual(app.plans[0].development,{start:request.start,end:request.end,rounds:[
    {start:request.start,end:'2016-12-11',sessions:1},
    {start:'2016-12-11',end:'2016-12-21',sessions:1},
    {start:'2016-12-21',end:request.end,sessions:1},
  ]});
  assert.equal(requests[0].profileRevision,'file-123');
  assert.equal(plan.status,'completed');
  assert.equal(plan.plan,'Compare spreads');
  const {overall,groups}=measurePromptCache(app.root.db,plan.id);
  assert.equal(overall.succeeded,10);
  assert.deepEqual(groups.filter(g=>g.continuedTurns).map(g=>[g.purpose,g.continuedTurns]).sort(),[
    ['factor',2],['study-diagnosis',2],['study-literature',2],
  ]);
  assert.deepEqual(app.diagnoses.map(d=>d.plan),[plan.plan,undefined,undefined]);
  const calls=await app.root.commit(tx=>listCalls(tx));
  assert.deepEqual(calls.map(c=>c.model).sort(),['diagnostic','diagnostic','diagnostic','planner','reader','reader','reader','writer','writer','writer']);
  assert.equal((await app.submit(request)).status,200);
  assert.equal(plan.rounds.length,3);
  assert.deepEqual(queries,[['liquidity','2016-12-01'],['liquidity','2016-12-11'],['liquidity bid ask spread','2016-12-11'],
    ['liquidity','2016-12-21'],['liquidity bid ask spread','2016-12-21']]);
  assert.deepEqual(plan.rounds.map(r=>r.replay),[requests[0].id,requests[1].id,requests[3].id]);
  assert.deepEqual(plan.rounds.slice(1).map(r=>r.baselineReplay),[requests[2].id,requests[4].id]);
  assert.ok(app.diagnoses.every(d=>d.feedback.every(row=>!('id' in row)&&!('factors' in row))));
  assert.equal(app.plans[0].synthesis,prompts[0].synthesis);
  assert.equal(app.diagnoses[2].feedback[0].hypothesis,'Test a reversal');
  assert.deepEqual(app.diagnoses[2].feedback.map(row=>row.role),['candidate','baseline']);
  assert.equal(plan.diagnosis,'Check spread drag');
  assert.equal(requests.length,5);
  const library=await app.root.commit(listPapers);
  assert.equal(library.length,3);
  assert.ok(library.every(p=>p.notes.mechanism==='Test reversal'));
  assert.deepEqual(library.find(p=>p.kind==='report').factors,plan.rounds.map(r=>r.factor));
  for(const [i,round] of plan.rounds.entries()){
    const factor=await app.read(round.factor),run=await app.read(round.replay);
    assert.deepEqual(run.factors,[round.factor]);
    assert.deepEqual(app.diagnoses[i].feedback[0].rank,run.receipt.metrics.study.rank);
    assert.deepEqual(app.diagnoses[i].feedback[0].icSamples,icSamples);
    const detail=app.diagnoses[i].feedback[0].factor;
    assert.deepEqual(detail.observations,{columns:['day','score'],rows:observations.map(Object.values)});
    assert.deepEqual(detail.partial,partial);
    assert.deepEqual(run.receipt.metrics.study.factor.observations,observations);
    assert.equal(factor.operator,i?'improve':'seed');
    assert.equal(factor.skill,'factor-'+factor.operator);
    assert.equal(factor.generation,i+1);
    assert.equal(factor.researchId,plan.id);
    assert.equal(factor.hypothesis,'Test a reversal');
    assert.equal(factor.references.length,i?3:2);
    assert.equal(prompts[i].plan,i?undefined:plan.plan);
    assert.deepEqual(prompts[i].evaluation,{start:run.start,end:run.end});
    assert.equal(prompts[i].synthesis,['Depth may explain spreads',...prompts[i].literature.map(p=>'['+p.id+'] '+p.kind)].join('\n'));
    assert.ok(prompts[i].literature.every(p=>p.notes&&!p.text));
    assert.equal(app.readings[i].literature.filter(p=>p.text).length,[2,1,0][i]);
    assert.equal(app.readings[i].literature.filter(p=>p.notes==='unchanged').length,[0,2,3][i]);
    assert.equal(prompts[i].literature.filter(p=>p.notes==='unchanged').length,[0,2,3][i]);
    if(i){
      assert.equal(factor.diagnosis,'Check spread drag');
      assert.equal(prompts[i].followupQuery,'liquidity bid ask spread');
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

test('a missing Codex executable keeps its startup error on the factor',async t=>{
  const app=service(t,async()=>{throw Error('CODEX_BINARY_UNAVAILABLE');},assert.fail);
  assert.equal((await app.finish(generate('A'))).error,'CODEX_BINARY_UNAVAILABLE');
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
      ...(brief==='bad'?{references:[null,{section:'1',application:'test'}]}:{})})};
  },async()=>({metrics:{study:{rank:{}}}}),async query=>{
    if(query.endsWith('bid ask spread'))throw Error('STUDY_LITERATURE_UNAVAILABLE');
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
    return {turnId,retryCount:0,text:JSON.stringify({source:'code '+inputs.length,
      ...(inputs.length===1?{title:'factor'}:{})})};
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
  assert.deepEqual(Object.keys(inputs[1]),['repair']);
  assert.equal(inputs[1].repair.error.field,'date');
  assert.equal(corrected.hypothesis,'Test a reversal');
  assert.deepEqual(corrected.references,inputs[1].repair.references);
  assert.ok(corrected.references.length);
  assert.equal(app.readings.length,1);
  assert.equal(app.plans.length,1);
});

test('fixed rounds honor retained baseline and refresh context after three generations',async t=>{
  let n=0;
  const plans=[];
  const app=service(t,async({onTurn,prompt})=>{
    plans.push(JSON.parse(prompt).plan);
    const turnId=randomUUID();
    await onTurn(turnId);
    return {turnId,retryCount:0,text:JSON.stringify({title:'factor',source:'code '+(++n)})};
  },async()=>({metrics:{study:{rank:{}}}}));
  app.actions.push('stop','keep','improve','stop');
  const result=await app.finish({action:'research',id:randomUUID(),brief:'private',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-31',fixedGenerations:true,generations:4,execute:false});
  assert.equal(result.rounds.length,4);
  assert.deepEqual(plans,[result.plan,undefined,undefined,result.plan]);
  assert.deepEqual(app.diagnoses.map(d=>d.plan),[result.plan,undefined,undefined,result.plan]);
  assert.deepEqual((await app.read(result.rounds[2].baselineReplay)).factors,[result.rounds[0].factor]);
  assert.deepEqual((await app.read(result.rounds[2].factor)).parents,[result.rounds[0].factor]);
});

test('study continuations require matching instructions and accessible history from the authorized account',async t=>{
  const root=new Store(':memory:'),sent=[];
  t.after(()=>root.close());
  const api={taskId:randomUUID(),transaction:root.commit,signal:ctx.abortSignal,now:Date.now};
  const login=account=>modelRoutes(null,{references:{chatgpt:account}});
  const model={connection:'chatgpt',authRef:'first',model:'writer',effort:'low',serviceTier:null};
  const prompt=JSON.stringify({brief:'fixed',literature:[{id:'paper'}]});
  const owner=ownerId=>({ownerId,model,skill:'factor-improve',generation:3,continuation:{literature:[]}});
  let missing=false;
  const ask=createAgent(async()=>({
    createThread:async()=>randomUUID(),unsubscribe:async()=>{},
    resumeThread:async()=>{if(missing)throw Error('no rollout found for thread id');},
    execute:async request=>{
      sent.push(request);
      const turnId=randomUUID();
      await request.onTurn(turnId);
      return {turnId,retryCount:0,text:JSON.stringify({title:'A',source:'code',hypothesis:'H',references:[null]})};
    },
  }));
  login('first');
  await root.commit(tx=>reserveCall(tx,{taskId:api.taskId,ownerType:'study',ownerId:'old',model,requestKey:'study:factor',
    purpose:'factor',sessionKey:api.taskId+':factor-improve:0',instructions:'Previous skill',prompt,continuation:['literature'],tools:[]}));
  await ask(api,ctx,'study:factor',prompt,owner('old'));
  const previous=sent.pop();
  await ask(api,ctx,'study:factor',prompt,owner('a'));
  assert.notEqual(sent[0].threadId,previous.threadId);
  assert.equal(sent[0].prompt,prompt);
  await ask(api,ctx,'study:factor',prompt,owner('b'));
  assert.equal(sent[1].threadId,sent[0].threadId);
  assert.deepEqual(JSON.parse(sent[1].prompt),{literature:[{id:'paper'}]});
  missing=true;
  await ask(api,ctx,'study:factor',prompt,owner('c'));
  assert.notEqual(sent[2].threadId,sent[1].threadId);
  assert.equal(sent[2].prompt,prompt);
  missing=false;
  login('second');
  await root.commit(tx=>allowReauth(tx,{ownerType:'study',ownerId:'d',model}));
  await ask(api,ctx,'study:factor',prompt,owner('d'));
  assert.notEqual(sent[3].threadId,sent[2].threadId);
  assert.equal(sent[3].prompt,prompt);
});

test('a saved first round can finish with its original action without another request',async t=>{
  const root=new Store(':memory:');
  t.after(()=>root.close());
  const api={taskId:randomUUID(),transaction:root.commit,signal:ctx.abortSignal,now:Date.now};
  const ownerId=randomUUID(),model={connection:'chatgpt',model:'diagnostic',effort:'low',serviceTier:null};
  const requestKey='study:diagnosis:'+randomUUID(),continuation={feedback:[{role:'candidate'}]};
  const answer={action:'keep',topic:'liquidity',diagnosis:'Retain this candidate.'};
  const prompt=JSON.stringify(continuation);
  await root.commit(tx=>{
    const {id}=reserveCall(tx,{taskId:api.taskId,ownerType:'study',ownerId,model,requestKey,
      purpose:'study-diagnosis',sessionKey:api.taskId+':study-diagnosis:0',instructions:'Compare the candidates.',
      prompt,continuation:Object.keys(continuation),tools:[]});
    tx.db.prepare("UPDATE model_calls SET status='completed',result=? WHERE id=?").run(JSON.stringify(answer),id);
  });
  const ask=createAgent(async()=>assert.fail('already answered'));
  const result=await ask(api,ctx,requestKey,prompt,{ownerId,model,generation:1,continuation});
  assert.deepEqual(JSON.parse(result),answer);
});

test('retrying a saved reading keeps its original paper ID schema',async t=>{
  const root=new Store(':memory:');
  t.after(()=>root.close());
  const api={taskId:randomUUID(),transaction:root.commit,signal:ctx.abortSignal,now:Date.now};
  const model={connection:'chatgpt',model:'reader',effort:'low',serviceTier:null},ownerId=randomUUID();
  const prompt=JSON.stringify({literature:[{id:'paper'}]});
  await root.commit(tx=>reserveCall(tx,{taskId:api.taskId,ownerType:'study',ownerId,model,requestKey:'study:literature',
    purpose:'study-literature',sessionKey:'legacy',instructions:'Copy each paperId.',prompt,tools:[]}));
  let schema;
  const ask=createAgent(async()=>({
    createThread:async()=>randomUUID(),unsubscribe:async()=>{},
    execute:async request=>{
      schema=request.outputSchema;
      const turnId=randomUUID();
      await request.onTurn(turnId);
      return {turnId,retryCount:0,text:'{"synthesis":"Summary","notes":[]}'};
    },
  }));
  await ask(api,ctx,'study:literature',prompt,{ownerId,model});
  assert.ok(schema.properties.notes.items.required.includes('paperId'));
  assert.ok(!schema.required.includes('relevance'));
});

test('portfolio shares first reading, compares singles and exclusions, then freezes one holdout', async t=>{
  const runs=[];
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    const title=JSON.parse(JSON.parse(prompt).brief).branchHypothesis;
    return {turnId,retryCount:0,text:JSON.stringify({title,source:'code '+title})};
  },async(_settings,_target,input)=>{
    runs.push(input);
    return {metrics:{study:{rank:{askToBid:{rankIC:.1}}}}};
  });
  const request={action:'research',id:randomUUID(),brief:'spreads',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-11',execute:false,generations:1,
    search:{objective:'Higher IC',branches:3,rankWeights:[1,2,3]}};
  const dates=Array.from({length:10},(_,i)=>'2016-12-'+String(i+1).padStart(2,'0'));
  const plan=await app.finish(request,async()=>({dates,inputs:['QuoteTick']}));
  assert.equal(plan.status,'completed',plan.error);
  assert.equal(app.readings.length,1);
  assert.equal(plan.validationIds.length,7);
  assert.equal(plan.selectedReplay,plan.validationIds[0]);
  assert.equal(runs.length,11);
  assert.equal(runs.at(-1).study.factors.length,3);
  assert.deepEqual(runs.at(-1).study.rankWeights,[1,2,3]);
  assert.ok(runs.every(r=>r.study.windowed));
  assert.equal(plan.verdict.outcome,'insufficient');
  assert.equal(measurePromptCache(app.root.db,plan.id).overall.requests,13);
  assert.equal(runs.filter(r=>r.start.startsWith('2016-12-09')).length,1);
  assert.equal((await app.submit(request)).status,200);
  assert.equal((await app.submit({...request,search:undefined})).status,409);
});

test('cash portfolio rejects sparse evidence before selection and checks the frozen holdout separately',async t=>{
  for(const validationActive of [0,1]){
    const runs=[];
    const app=service(t,async({prompt,onTurn})=>{
      const turnId=randomUUID();
      await onTurn(turnId);
      const title=JSON.parse(JSON.parse(prompt).brief).branchHypothesis;
      return {turnId,retryCount:0,text:JSON.stringify({title,source:'source '+title})};
    },async(_settings,_target,input)=>{
      runs.push(input);
      const activeDays=input.start.startsWith('2016-12-13')?0:validationActive;
      return {metrics:{study:{rank:{},costs:{status:'reconciled'},sessions:{invalidSessions:[],
        stability:{blocks:[{activeDays},{activeDays:1},{activeDays:1}],positiveBlocks:2}}}}};
    });
    const request={action:'research',id:randomUUID(),brief:'fees',query:'liquidity',config,
      target:'history',start:'2016-12-01',end:'2016-12-16',execute:true,generations:1,
      search:{objective:'Net',branches:2,stability:{minActiveDaysPerBlock:1,minPositiveBlocks:2}}};
    const dates=Array.from({length:15},(_,i)=>'2016-12-'+String(i+1).padStart(2,'0'));
    const describe=async()=>({dates,inputs:['QuoteTick']});
    assert.equal((await app.submit({...request,execute:false},describe)).status,400);
    assert.equal((await app.submit({...request,search:{...request.search,stability:{minActiveDaysPerBlock:2}}},describe)).status,400);
    const plan=await app.finish(request,describe);
    assert.equal(plan.status,'completed',plan.error);
    assert.equal(!!plan.holdoutReplay,Boolean(validationActive));
    if(validationActive)assert.match(plan.verdict.reason,/Insufficient active/);
    else assert.match(plan.diagnosis,/No reconciled/);
    assert.equal(runs.length,5+validationActive);
  }
});

test('a tied portfolio cannot pass a strict native single control gate',async t=>{
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    const title=JSON.parse(JSON.parse(prompt).brief).branchHypothesis;
    return {turnId,retryCount:0,text:JSON.stringify({title,source:'source '+title})};
  },async()=>({metrics:{study:{rank:{},costs:{status:'reconciled'},sessions:{invalidSessions:[],fills:4,
    stability:{worstBlockNet:'-0.01',blocks:[1,2,3].map(i=>({first:String(i),last:String(i),activeDays:1})),positiveBlocks:2}}}}}));
  const dates=Array.from({length:15},(_,i)=>'2016-12-'+String(i+1).padStart(2,'0'));
  const plan=await app.finish({action:'research',id:randomUUID(),brief:'test',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-16',execute:true,generations:1,
    search:{objective:'Worst third',branches:2,stability:{beatSinglesBy:'worstBlockNet'}}},
    async()=>({dates,inputs:['QuoteTick']}));
  assert.equal(plan.status,'completed',plan.error);
  assert.equal(plan.holdoutReplay,undefined);
  assert.match(plan.diagnosis,/No reconciled/);
  assert.match(plan.validationIssues[plan.validationIds[0]],/superiority/);
});

test('native holdout profit checks cannot be overruled by an optimistic model',async()=>{
  const {holdoutIssue}=await import('../src/studies.ts');
  const rule={minActiveDaysPerBlock:1,minPositiveBlocks:2,holdoutProfit:'positiveExBestDay' as const};
  const stability={positiveBlocks:2,blocks:[1,2,3].map(()=>({activeDays:1}))};
  assert.equal(holdoutIssue({stability},rule)?.outcome,'insufficient');
  assert.equal(holdoutIssue({stability:{...stability,positiveExBestDay:false}},rule)?.outcome,'fail');
  assert.equal(holdoutIssue({stability:{...stability,positiveExBestDay:true}},rule),undefined);
  assert.equal(holdoutIssue({stability:{...stability,positiveNet:false}},{...rule,holdoutProfit:'positiveNet'})?.outcome,'fail');
});

test('specified pairs use original branch weights and the holdout remains unique', async t=>{
  const runs=[],limits=[];
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    const title=JSON.parse(JSON.parse(prompt).brief).branchHypothesis;
    return {turnId,retryCount:0,text:JSON.stringify({title,source:'code '+title})};
  },async(_settings,_target,input)=>{
    runs.push(input);
    return {metrics:{study:{rank:{askToBid:{rankIC:.1}}}}};
  },async(...args)=>{
    limits.push(args[5]);
    return [{kind:'paper',text:'excerpt'}];
  });
  const request={action:'research',id:randomUUID(),brief:'spreads',query:'options',config,literatureLimit:6,
    target:'history',start:'2016-12-01',end:'2016-12-11',execute:false,generations:1,
    search:{objective:'Higher IC',branches:4,rankWeights:[1,2,3,4],additionalGroups:[[3,1],[1,3],[2,4],[2,3,4]]}};
  for(const group of [[1,5],[2,2],[0,1],[1]])assert.equal((await app.submit({
    ...request,search:{...request.search,additionalGroups:[group]}})).status,400);
  const dates=Array.from({length:10},(_,i)=>'2016-12-'+String(i+1).padStart(2,'0'));
  const plan=await app.finish(request,async()=>({dates,inputs:['QuoteTick']}));
  assert.equal(plan.status,'completed',plan.error);
  assert.deepEqual(limits,[6]);
  assert.equal(plan.validationIds.length,11);
  const pairs=await Promise.all(plan.validationIds.slice(9).map(app.read));
  assert.deepEqual(pairs.map(r=>r.rankWeights),[[1,3],[2,4]]);
  assert.equal(runs.filter(r=>r.start.startsWith('2016-12-09')).length,1);
  assert.equal((await app.submit(request)).status,200);
});

test('pinned parallel development retains the baseline when repairing a failed candidate',async t=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {targetSummary}=await import('../src/strategy.ts');
  const dir=await mkdtemp(tmpdir()+'/alpha-pair-');
  const prior=process.env.ALPHA_BACKTEST_CONCURRENCY;
  process.env.ALPHA_BACKTEST_CONCURRENCY='2';
  t.after(async()=>{
    if(prior===undefined)delete process.env.ALPHA_BACKTEST_CONCURRENCY;
    else process.env.ALPHA_BACKTEST_CONCURRENCY=prior;
    await rm(dir,{recursive:true,force:true});
  });
  const starts=[],terms=[];
  let n=0;
  const app=service(t,async({onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    n++;
    return {turnId,retryCount:0,text:JSON.stringify({source:'code '+n,...(n===3?{}:{title:'test'})})};
  },async(_settings,_target,input)=>{
    const code=input.study.factors[0].source;
    starts.push(code);
    if(code==='code 2')throw Object.assign(Error('STRATEGY_FACTOR_ERROR'),
      {detail:{index:0,line:6,type:'AttributeError',field:'date'}});
    return {id:input.id,metrics:{study:{rank:{}}}};
  },async query=>{
    terms.push(query);
    return [{kind:'paper',url:query,text:'excerpt'}];
  });
  app.target.profile=dir+'/profile.json';
  await writeFile(app.target.profile,JSON.stringify({allow:['backtest'],catalog:dir,
    immutable_catalog_sha256:'f'.repeat(64),
    session_schedule:['01','02'].map(d=>({at_ns:String(Date.parse('2016-12-'+d)*1e6)})),
    run:{venues:[{}],data:[{data_cls:'QuoteTick',instrument_ids:['A.XSIM']}]}}));
  const plan=await app.finish({action:'research',id:randomUUID(),brief:'private',query:'options',config,
    target:'history',start:'2016-12-01',end:'2016-12-03',execute:false,generations:2},targetSummary);
  assert.equal(plan.status,'completed',plan.error);
  assert.deepEqual(starts.sort(),['code 1','code 1','code 2','code 3']);
  assert.deepEqual(terms,['options','options','option bid ask spread']);
  const last=plan.rounds.at(-1);
  const baseline=await app.read(last.baselineReplay);
  assert.ok(baseline.reusedReplay);
  assert.equal(baseline.receipt.id,last.baselineReplay);
  assert.ok((await app.read(last.factor)).repairOf);
});

test('duplicate retained source never silently substitutes a different branch in a requested pair',async t=>{
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    const title=JSON.parse(JSON.parse(prompt).brief).branchHypothesis;
    return {turnId,retryCount:0,text:JSON.stringify({title:'same title',source:title==='test 2'?'code test 0':'code '+title})};
  },async()=>({metrics:{study:{rank:{}}}}));
  const request={action:'research',id:randomUUID(),brief:'test',query:'options',config,
    target:'history',start:'2016-12-01',end:'2016-12-11',execute:false,generations:1,
    search:{objective:'Higher IC',branches:4,additionalGroups:[[3,4]]}};
  const dates=Array.from({length:10},(_,i)=>'2016-12-'+String(i+1).padStart(2,'0'));
  const plan=await app.finish(request,async()=>({dates,inputs:['QuoteTick']}));
  assert.equal(plan.validationIds.length,7);
  assert.deepEqual(plan.skippedGroups.map(g=>g.branches),[[3,4]]);
  const call=app.root.db.prepare("SELECT request_json FROM model_calls WHERE owner_id=? AND request_key='study:selection'").get(plan.id);
  const {reports}=JSON.parse(JSON.parse(call.request_json).prompt);
  assert.deepEqual(reports.map(r=>r.branches),[[1,2,4],[1],[2],[4],[2,4],[1,4],[1,2]]);
});

test('holdout controls preserve relative ranks and skip an identical equal-weight basket',async()=>{
  const {holdoutGroups}=await import('../src/windows.ts');
  const ids=['a','b','c'];
  assert.deepEqual(holdoutGroups(ids,[4,2,7],['leaveOneOut','equalWeight']),[
    {factors:['b','c'],rankWeights:[2,7],roles:['leaveOneOut:1']},
    {factors:['a','c'],rankWeights:[4,7],roles:['leaveOneOut:2']},
    {factors:['a','b'],rankWeights:[4,2],roles:['leaveOneOut:3']},
    {factors:ids,roles:['equalWeight']},
  ]);
  assert.deepEqual(holdoutGroups(ids,[3,3,3],['equalWeight']),[]);
  assert.deepEqual(holdoutGroups(ids,undefined,['equalWeight']),[]);
});

test('one holdout handles shared control roles, failed replays and incompatible receipts independently',async t=>{
  const runs=[];
  const app=service(t,async({prompt,onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    const title=JSON.parse(JSON.parse(prompt).brief).branchHypothesis;
    return {turnId,retryCount:0,text:JSON.stringify({title,source:'code '+title})};
  },async(_settings,_target,input)=>{
    const {factors,rankWeights}=input.study;
    const holdout=input.start.startsWith('2016-12-09');
    if(holdout)runs.push(input.id);
    if(holdout&&factors.length===1&&factors[0].title==='test 0')throw Error('STRATEGY_RECEIVER_TIMEOUT');
    const net=rankWeights?'7':'2';
    return {nautilus:holdout&&factors.length===1?'other':'current',metrics:{study:{rank:{},
      costs:{status:'reconciled',pnl:{net}},sessions:{invalidSessions:[],openingBalance:'1000',currency:'USD',
        daily:[{date:'2016-12-09',return:Number(net)/1000}]}}}};
  });
  const request={action:'research',id:randomUUID(),brief:'fees',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-11',execute:true,generations:1,
    search:{objective:'Net versus controls',branches:2,rankWeights:[4,2],
      holdoutControls:['members','leaveOneOut','equalWeight']}};
  const dates=Array.from({length:10},(_,i)=>'2016-12-'+String(i+1).padStart(2,'0'));
  const plan=await app.finish(request,async()=>({dates,inputs:['QuoteTick']}));
  assert.equal(plan.status,'completed',plan.error);
  assert.deepEqual(runs.sort(),[plan.holdoutReplay,...plan.holdoutControlIds].sort());
  const [a,b,equal]=plan.holdoutControlIds.map(id=>plan.holdoutComparisons[id]);
  assert.deepEqual(a,{roles:['member:1','leaveOneOut:2'],error:'STRATEGY_RECEIVER_TIMEOUT'});
  assert.deepEqual(b,{roles:['member:2','leaveOneOut:1'],error:'STUDY_COMPARISON_MISMATCH'});
  assert.deepEqual(equal.roles,['equalWeight']);
  assert.equal(equal.comparison.netDelta,'5');
  assert.equal(equal.comparison.pairedDays,1);
  assert.equal(equal.measured.netPnl,'2');
  assert.equal(plan.holdoutMeasured.netPnl,'7');
  const call=app.root.db.prepare("SELECT request_json FROM model_calls WHERE owner_id=? AND request_key='study:verdict'").get(plan.id);
  const prompt=JSON.parse(JSON.parse(call.request_json).prompt);
  assert.equal(prompt.holdoutReplay,plan.holdoutReplay);
  assert.deepEqual(prompt.selectionHistory,{end:'2016-12-09',incomplete:true,retrospective:false});
  assert.deepEqual(prompt.controls.map(c=>c.id),plan.holdoutControlIds);
  assert.equal(prompt.controls[0].error,a.error);
  assert.equal(prompt.controls[2].comparison.pairedDays,1);
  assert.ok(!('daily' in prompt.controls[2].comparison));
  assert.equal((await app.submit(request)).status,200);
  assert.equal(runs.length,4);
});

test('an open plan may finish after reading, without making a factor or a replay',async t=>{
  const app=service(t,assert.fail,assert.fail);
  app.next.push('conclude');
  const root=await app.finish({action:'research',id:randomUUID(),brief:'private',query:'liquidity',config,
    target:'history',start:'2016-12-01',end:'2016-12-31',execute:false});
  assert.equal(root.status,'completed');
  assert.equal(root.rounds.length,1);
  assert.equal(root.rounds[0].decision,'stop');
  assert.equal(root.rounds[0].replay,undefined);
  assert.equal(root.rounds[0].selectedFactor,undefined);
  const placeholder=await app.read(root.rounds[0].factor);
  assert.equal(placeholder.status,'completed');
  assert.ok(placeholder.synthesis);
  assert.equal(placeholder.source,undefined);
  assert.equal((await app.submit(replay(placeholder.id))).body.code,'STUDY_FACTOR_NOT_READY');
  const papers=await app.root.commit(tx=>listPapers(tx));
  assert.ok(papers.every(p=>p.notes&&!p.factors.length));
});

test('source review uses this round and its final decision, while background examples obey the cutoff',async t=>{
  let version=0;
  const app=service(t,async({onTurn})=>{
    const turnId=randomUUID();
    await onTurn(turnId);
    return {turnId,retryCount:0,text:JSON.stringify({title:'title',source:'v'+(++version)})};
  },async()=>({metrics:{study:{factor:{selected:1},rank:{askToBid:{rankIC:0.1}}}}}));
  app.inspect.push('none','both');
  app.actions.push('improve','stop','keep');
  const request={action:'research',id:randomUUID(),brief:'private',query:'stock liquidity',config,generations:2,basis:{},
    target:'history',start:'2016-12-01',end:'2016-12-31',execute:false};
  const item=await app.finish(request),[a,b]=item.rounds;
  assert.equal(item.status,'completed');
  assert.equal(b.decision,'keep');
  assert.equal(b.selectedFactor,a.factor);
  assert.equal(app.diagnoses.length,3);
  assert.deepEqual(app.diagnoses[2].sources,{candidate:'v2',baseline:'v1'});
  assert.equal(app.diagnoses[2].feedback,undefined);
  const next={...generate('next'),researchEnd:item.end,
    basis:{contextReplays:[b.baselineReplay,b.baselineReplay],selectedBy:[b.replay],externalEnd:'2017-01-02'}};
  assert.equal((await app.submit({...next,researchEnd:'2016-12-30'})).body.code,'STUDY_LINEAGE_DATES');
  assert.equal((await app.submit({...next,basis:{selectedBy:[a.factor]}})).body.code,'STUDY_BASIS_INVALID');
  const child=await app.finish(next);
  assert.equal(child.status,'ready');
  assert.equal((await app.submit(next)).status,200);
  assert.equal((await app.submit({...next,basis:undefined})).status,409);
  const context=app.plans.at(-1).contextReplays;
  assert.deepEqual(app.plans.at(-1).selectionHistory,{end:'2017-01-02',incomplete:false,retrospective:true});
  assert.equal(context.length,1);
  assert.equal(context[0].role,'baseline');
  assert.equal(context[0].diagnosis,undefined);
  assert.equal(context[0].measured.selected,1);
  assert.doesNotMatch(JSON.stringify(app.plans.at(-1)),new RegExp(b.replay));
  const summary=await app.root.commit(tx=>basisSummary(child,studyIndex(tx)));
  assert.equal(summary.end,'2017-01-02');
  assert.equal(summary.retrospective,true);
  assert.equal(summary.incomplete,false);
  assert.deepEqual(new Set(summary.selectedBy),new Set([a.replay,b.replay,b.baselineReplay]));
  assert.equal((await app.root.commit(tx=>basisSummary(getStudy(tx,a.factor),studyIndex(tx)))).end,request.start);

  const later=await app.finish({...replay(a.factor),end:item.end,basis:{externalEnd:summary.end}});
  const revision={...generate('revision'),researchEnd:item.end,parents:[a.factor],feedback:[later.id]};
  assert.equal((await app.submit({...revision,parents:[child.id],feedback:undefined})).body.code,'STUDY_LINEAGE_DATES');
  assert.equal((await app.submit(revision)).body.code,'STUDY_LINEAGE_DATES');
  const admitted={...revision,researchEnd:summary.end,basis:{selectedBy:[later.id],externalEnd:'2017-01-03'}};
  assert.equal((await app.finish(admitted)).status,'ready');
  assert.equal(app.plans.at(-1).selectionHistory.retrospective,true);
  assert.equal((await app.submit(admitted)).status,200);
});
