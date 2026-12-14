import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAgent,readLead} from '../src/agent.ts';
import {TurnError,type TurnRequest,type TurnResult} from '../src/codex/client.ts';
import {deltaUsage,listCalls,modelUsage,resolveCall,showCall} from '../src/model-log.ts';
import {TurnQueue} from '../src/provider-timings.ts';
import {config,until,workflow} from './workflow-fixture.ts';

function tokens(n:number){
  return {inputTokens:8*n,cachedInputTokens:3*n,outputTokens:2*n,reasoningOutputTokens:n,cacheWriteInputTokens:0,totalTokens:10*n};
}

function offline(execute:(request:TurnRequest,signal:AbortSignal)=>Promise<TurnResult>,
  reconcile:()=>Promise<TurnResult|null>=async()=>null){
  return createAgent(async()=>({
    execute,reconcile,createThread:async()=>crypto.randomUUID(),forkThread:async()=>crypto.randomUUID(),
    resumeThread:async()=>{},unsubscribe:async()=>{},
  }));
}

test('model slots rotate owners and cancelled waiters never occupy a slot',async()=>{
  const queue=new TurnQueue(),signal=new AbortController().signal,cancel=new AbortController();
  const free=await queue.acquire('a',1,signal);
  const a=queue.acquire('a',1,signal),late=queue.acquire('a',1,signal),b=queue.acquire('b',1,signal);
  const dropped=queue.acquire('dropped',1,cancel.signal);
  cancel.abort();
  await assert.rejects(dropped,/aborted/);
  free();
  (await a)();
  (await b)();
  (await late)();
  assert.equal(queue.active,0);
});

test('model connection ramps after ten clean turns, stops new sends during cooldown and drains to the reduced limit',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const queue=new TurnQueue(),take=()=>queue.acquire('owner',8,new AbortController().signal);
  const a=await take(),b=await take(),third=take();
  for(let i=0;i<9;i++)queue.completed(true);
  assert.equal(queue.active,2);
  queue.completed(true);
  const c=await third;
  assert.equal(queue.active,3);
  queue.rateLimited(1000);
  const fourth=take(),fifth=take();
  a();b();c();
  t.mock.timers.tick(999);
  assert.equal(queue.active,0);
  t.mock.timers.tick(1);
  assert.equal(queue.active,1);
  (await fourth)();
  (await fifth)();
  assert.equal(queue.active,0);
});

test('native recovery releases only its own estimated delay and preserves Retry-After',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const queue=new TurnQueue(),take=()=>queue.acquire('owner',8,new AbortController().signal);
  queue.rateLimited(60_000,'a');
  queue.rateLimited(60_000,'b');
  const first=take(),second=take();
  queue.completed(false,'a');
  t.mock.timers.tick(1000);
  assert.equal(queue.active,0);
  queue.rateLimited(2000);
  queue.completed(false,'b');
  t.mock.timers.tick(1999);
  assert.equal(queue.active,0);
  t.mock.timers.tick(1);
  assert.equal(queue.active,1);
  (await first)();
  (await second)();
});

test('an unknown outcome replays once across restart, then a manual retry cannot replenish replay',async t=>{
  const seen=new Set<string>();
  const prompts:string[]=[];
  const app=await workflow(t,{},offline(async request=>{
    prompts.push(request.prompt);
    seen.add(request.attemptId);
    await request.onTurn(crypto.randomUUID());
    throw Error('stream disconnected');
  }));
  const task=await app.start();
  const blocked=()=>until(async()=> (await app.read()).status==='blocked');
  await blocked();
  app.driver.operatorContract='New instructions after an upgrade';
  await app.restart();
  const [call]=await app.root.commit(tx=>listCalls(tx,'test'));
  assert.equal(call.errorCode,'MODEL_OUTCOME_UNKNOWN');
  assert.equal(seen.size,2);
  const id=String(call.id);
  await app.root.commit(tx=>resolveCall(tx,id,'retry'));
  app.h.resume();
  await blocked();
  const run=await app.read(),detail=await app.root.commit(tx=>showCall(tx,id));
  assert.equal(run.modelSubmissions,1);
  assert.equal(run.modelAttempts,3);
  assert.equal(run.possibleDuplicateCharges,2);
  assert.equal(run.usageComplete,false);
  assert.deepEqual(detail!.attempts.map(a=>a.replayCount),[0,1,2]);
  assert.equal(seen.size,3);
  assert.deepEqual(prompts,[prompts[0],prompts[0],prompts[0]]);
  await app.root.commit(tx=>resolveCall(tx,id,'fail'));
  app.h.resume();
  assert.equal((await app.wait(task)).status,'failed');
  assert.equal(seen.size,3);
  assert.deepEqual(app.reports,[]);
});

function lead(request:TurnRequest){
  const {branches}=JSON.parse(request.prompt.split('\n').find(line=>line.startsWith('{"branches":'))!);
  return JSON.stringify({briefs:branches.map(({branchId})=>({branchId,hypothesis:'Price reversal'})),sourceIds:[]});
}

test('after restart a completed turn recovered from history is accepted without dispatching again',async t=>{
  const entered=Promise.withResolvers<void>();
  let answer='',attempts=0;
  const app=await workflow(t,{},offline(async(request,signal)=>{
    attempts++;
    answer=lead(request);
    await request.onTurn('lead-turn');
    entered.resolve();
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  },async()=>({text:answer,turnId:'lead-turn',retryCount:0})));
  const c=config();c.rules.maxModelCalls=1;
  const task=await app.start(c);
  await entered.promise;
  await app.restart();
  await app.wait(task);
  const [call]=await app.root.commit(tx=>listCalls(tx,'test'));
  assert.equal(call.status,'completed');
  assert.equal(attempts,1);
  assert.equal((await app.read()).usageComplete,false);
  assert.deepEqual(app.reports,[]);
});

test('tool outputs are replayable, retries reuse the role thread and charge only token deltas',async t=>{
  const threads=new Set<string>();
  let count=0,answer='';
  const app=await workflow(t,{},offline(async request=>{
    const turnId='turn'+(++count);
    threads.add(request.threadId);
    await request.onTurn(turnId);
    assert.ok(request.outputSchema);
    const search=()=>request.tool!('search_local_factors',{query:'*'},'call-1',turnId);
    const first=await search();
    assert.equal(await search(),first);
    assert.equal(JSON.parse(first).status,'no_match');
    await assert.rejects(request.tool!('search_public_research',{},'call-2',turnId),/SEARCH_DENIED/);
    if(count===1){
      request.onRetry!(new TurnError('rateLimitExceeded'));
      answer=lead(request);
    }
    else assert.doesNotMatch(request.prompt,/"branches":/);
    return {text:count===1?'{}':answer,turnId,usage:tokens(count),retryCount:1,firstTextMs:2};
  }));
  const c=config('test',{localFactorSearch:true});c.rules.maxModelCalls=2;
  await app.wait(await app.start(c));
  assert.deepEqual(app.reports,[]);
  assert.equal(threads.size,1);
  assert.equal((await app.read()).modelSubmissions,2);
  assert.deepEqual(await app.root.commit(modelUsage),{models:{'api-key/gpt-5.4':{...tokens(2),incomplete:false}}});
  assert.equal(deltaUsage(tokens(1),tokens(2)),undefined);
});

test('unrecognized branches and duplicates fail without erasing valid partial replies',()=>{
  const branches=[{id:'a'},{id:'b'}];
  const one={branchId:'a',hypothesis:'pressure'};
  const read=briefs=>readLead(JSON.stringify({briefs}),branches);
  assert.deepEqual(read([one]).briefs,{a:'pressure'});
  assert.throws(()=>read([one,one]),/MODEL_FORMAT/);
  assert.throws(()=>read([{...one,branchId:'other'}]),/MODEL_FORMAT/);
});

test('a parallel blend receives only the definitions it names, regardless of reply order',()=>{
  const read=ids=>readLead(JSON.stringify({briefs:[
    {branchId:'0.2',hypothesis:'0.5 * A + 0.5 * B',componentBranchIds:ids},
    {branchId:'0.1',hypothesis:'B = prior return'},
    {branchId:'0.0',hypothesis:'A = depth imbalance'},
    {branchId:'0.5',hypothesis:'unrelated'},
  ]}),['0.0','0.1','0.2','0.5'].map(id=>({id})));
  const {briefs,components}=read(['0.0','0.1','0.0']);
  assert.deepEqual(components,{'0.2':['0.0','0.1']});
  assert.equal(briefs['0.2'],'0.5 * A + 0.5 * B\nComponent 0.0 — A = depth imbalance\nComponent 0.1 — B = prior return');
  assert.equal(briefs['0.1'],'B = prior return');
  for(const id of ['0.2','missing','constructor'])assert.throws(()=>read([id]),/MODEL_FORMAT/);
});

test('a definite rejection is not replayed',async t=>{
  const app=await workflow(t,{},offline(async()=>{throw new TurnError('rejected','No such model');}));
  const task=await app.start();
  assert.equal((await app.wait(task)).status,'failed');
  assert.equal((await app.read()).modelAttempts,1);
});

test('a definite connection failure resumes only the missing stage and counts reported usage',async t=>{
  let sent=0;
  const app=await workflow(t,{},offline(async request=>{
    const turnId='turn-'+(++sent);
    await request.onTurn(turnId);
    if(sent===1)throw Object.assign(new TurnError('responseStreamDisconnected'),{usage:tokens(1)});
    return {text:lead(request),turnId,usage:tokens(2),retryCount:0};
  }));
  const c=config();c.rules.maxModelCalls=1;
  await app.wait(await app.start(c));
  const [call]=await app.root.commit(tx=>listCalls(tx,'test'));
  const detail=await app.root.commit(tx=>showCall(tx,String(call.id)));
  assert.equal(sent,2);
  assert.equal(detail!.attempts[0].reason,'MODEL_TRANSPORT');
  assert.equal(detail!.attempts[0].replayCount,0);
  assert.equal(detail!.attempts[1].status,'succeeded');
  assert.equal((await app.read()).modelSubmissions,1);
  assert.deepEqual(await app.root.commit(modelUsage),{models:{'api-key/gpt-5.4':{...tokens(3),incomplete:false}}});
});

test('a research cycle isolates the promotion reviewer and only enables tools for Lead and Research',async t=>{
  const roles=new Map<string,string>();
  const ask=createAgent(async()=>({
    async createThread({instructions,baseInstructions,tools}){
      assert.match(baseInstructions,/factor research agent/);
      const role=instructions.split('\n')[0],id=crypto.randomUUID();
      assert.deepEqual(tools?.map(t=>t.name),['Lead','Research'].includes(role)?['search_local_factors']:[]);
      roles.set(id,role);
      return id;
    },
    resumeThread:async()=>{},unsubscribe:async()=>{},reconcile:async()=>null,forkThread:async()=>assert.fail(),
    async execute(request){
      const role=roles.get(request.threadId),turnId=crypto.randomUUID();
      await request.onTurn(turnId);
      const text=role==='Lead'?lead(request):JSON.stringify(role==='Research'
        ?{status:'supported',name:'Price',hypothesis:'Price predicts reversal',formula:'price',rationale:'Reversion',
          fields:['price'],mode:'time_series',expectedDirection:'exploratory',change:null,sparse:false,sourceIds:[],reason:null}
        :role==='Coder'?{status:'supported',code:'def factor(df):\n    return df.price',inputsReason:null,reason:null,
          inputs:{fields:['price'],minHistory:1,windowSeconds:null,maxAgeSeconds:null}}
        :{codeQuality:{pass:true,reason:'',counterexample:null,inputCorrection:null},logic:{pass:true,reason:''},missingUnit:null});
      return {text,turnId,usage:tokens(1),retryCount:0};
    },
  }));
  const app=await workflow(t,{},ask);
  await app.wait(await app.start(config('test',{localFactorSearch:true})));
  const run=await app.read();
  assert.deepEqual(app.reports,[]);
  assert.deepEqual([...roles.values()],['Lead','Research','Coder','Reviewer','Reviewer']);
  assert.equal(run.modelSubmissions,5);
  assert.equal(run.modelAttempts,5);
  assert.equal(run.usageComplete,true);
  assert.equal(run.generations[0].rows[0].promotion?.status,'confirmed');
});

test('a changed account blocks a pending turn until explicitly authorized without duplicating it',async t=>{
  const {modelRoutes}=await import('../src/model-routes.ts');
  const {settingsStore}=await import('../src/settings.ts');
  const connect=(authRef:string)=>modelRoutes(settingsStore('.'),{references:{'api-key':authRef}});
  connect('first');
  const entered=Promise.withResolvers<void>();
  let answer='',sent=0;
  const app=await workflow(t,{},offline(async(request,signal)=>{
    sent++;
    answer=lead(request);
    await request.onTurn('t1');
    entered.resolve();
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
  },async()=>({text:answer,turnId:'t1',retryCount:0})));
  const c=config();c.rules.maxModelCalls=1;
  c.profiles.lead={...c.profiles.lead,authRef:'first'};
  const task=await app.start(c);
  await entered.promise;
  connect('second');
  await app.restart();
  await until(async()=> (await app.read()).status==='blocked');
  const [call]=await app.root.commit(tx=>listCalls(tx,'test'));
  assert.equal(call.errorCode,'MODEL_AUTH_REQUIRED');
  await app.root.commit(tx=>resolveCall(tx,String(call.id),'retry'));
  app.h.resume();
  await app.wait(task);
  assert.equal((await app.root.commit(tx=>showCall(tx,String(call.id))))!.status,'completed');
  assert.equal(sent,1);
  assert.deepEqual(app.reports,[]);
});

test('stopping a blocked run cancels the model call and rejects future retries',async t=>{
  let count=0;
  const app=await workflow(t,{},offline(async()=>{
    count++;
    throw Error('stream lost');
  }));
  const job=await app.start();
  await until(async()=> (await app.read()).status==='blocked');
  const id=(await app.read()).blockedCallId!;
  await app.h.abortJob(job);
  await app.wait(job);
  await app.restart();
  assert.equal((await app.read()).status,'stopped');
  assert.equal((await app.root.commit(tx=>showCall(tx,id)))!.status,'cancelled');
  await assert.rejects(app.root.commit(tx=>resolveCall(tx,id,'retry')),/BAD_REQUEST/);
  assert.equal(count,2);
});

test('rate-limit waiting survives restart without spending the duplicate replay or another logical call',async t=>{
  let count=0;
  const app=await workflow(t,{},offline(async request=>{
    if(!count++)throw new TurnError('rateLimitExceeded','Retry after 1s');
    await request.onTurn('second');
    return {text:lead(request),turnId:'second',retryCount:0};
  }));
  const c=config();c.rules.maxModelCalls=1;
  const job=await app.start(c);
  await until(async()=> (await app.root.commit(tx=>listCalls(tx,'test')))[0]?.status==='waiting');
  await app.restart();
  await app.wait(job);
  const run=await app.read();
  assert.equal(run.modelSubmissions,1);
  assert.equal(run.modelAttempts,2);
  assert.equal(run.possibleDuplicateCharges??0,0);
  assert.deepEqual(app.reports,[]);
});
