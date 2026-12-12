import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {createModels} from '@earendil-works/pi-ai/models';
import {openaiProvider} from '@earendil-works/pi-ai/providers/openai';
import {createRegistry,Harness} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createCogAlpha} from '../src/extension.ts';
import {piAsk} from '../src/agent.ts';
import {RunRecord} from '../src/run-state.ts';
import {config,startRun} from './workflow-fixture.ts';
import {observeResearchProvider} from '../src/provider-timings.ts';

// Real Pi OpenAI adapter, Responses SSE parser, SDK retry and durable scheduler; no external model request.
function responses(text:string,interrupt=false){
  const item={type:'message',id:'msg-test',role:'assistant',content:[{type:'output_text',text}]};
  const encoder=new TextEncoder();
  return new Response(new ReadableStream({async start(controller){
    const event=(value:unknown)=>controller.enqueue(encoder.encode('data: '+JSON.stringify(value)+'\n\n'));
    await delay(5);
    event({type:'response.created',response:{id:'resp-test'}});
    await delay(10);
    if(!interrupt){
      event({type:'response.output_item.done',output_index:0,item});
      event({type:'response.completed',response:{id:'resp-test',status:'completed',output:[item]}});
    }
    controller.close();
  }}),{headers:{'Content-Type':'text/event-stream'}});
}

test('provider retries retain failed work, actual stream event timing and separate backoff',async()=>{
  const intercepted=Promise.withResolvers<void>();
  const scoreBegins:number[]=[];
  const roles=new Map<string,string>();
  let drafts=0;
  const fetchFixture:typeof fetch=async(_input,options)=>{
    const body=JSON.parse(options!.body as string);
    const user=body.input.findLast((entry:any)=>entry.role==='user');
    const prompt=typeof user.content==='string'?user.content:user.content.map((item:any)=>item.text).join('');
    const role=roles.get(prompt);
    if(role==='lead'){
      const plan=JSON.parse(prompt.split('\n').find((line:string)=>line.startsWith('{"lenses"')));
      return responses(JSON.stringify({briefs:Object.fromEntries(plan.lenses.map(({name}:any)=>[name,'Test the native price.']))}));
    }
    if(role==='research')return responses(JSON.stringify({name:'native',hypothesis:'Price predicts reversal.',formula:'price',fields:['price'],rationale:'Test the raw price.'}));
    if(role==='reviewer')return responses('{"codeQuality":{"pass":true,"reason":"Valid"},"logic":{"pass":true,"reason":"Valid"}}');
    assert.equal(role,'coder');
    drafts++;
    if(drafts===1)return new Response('{"error":{"message":"server overloaded, private diagnostic"}}',{
      status:503,headers:{'Content-Type':'application/json','retry-after-ms':'24'}
    });
    if(drafts===2)return responses('',true);
    if(drafts===3){
      intercepted.resolve();
      await delay(30_000,undefined,{signal:options!.signal!});
    }
    return responses('{"code":"price","inputs":{"fields":["price"]}}');
  };
  const provider=observeResearchProvider(openaiProvider());
  const models=createModels();
  models.setProvider({...provider,auth:{apiKey:{name:'Fixture',resolve:async()=>({auth:{apiKey:'fixture'},source:'test'})}},
    streamSimple:(model,context,options)=>provider.streamSimple(model,context,{...options,fetch:fetchFixture})});
  const registry=createRegistry();
  const {Run,extension}=createCogAlpha({stateDir:'.',nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:['quality'],contract:'Produce a research artifact.',
    prepare:async()=>({rows:3,labelRows:3,columns:['price']}),
    score:async()=>{scoreBegins.push(Date.now());return {scores:{quality:1}};},
  },(...args)=>{roles.set(args[3],args[5]!);return piAsk(...args);});
  registry.install(extension);
  const dir=await mkdtemp(join(tmpdir(),'az-provider-timings-'));
  const open=async()=>Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),
    {models,registry,settings:{stream:{maxRetries:1},retry:{baseDelayMs:50}}},ctx);
  let h=await open();
  try{
    const root=await h.root(ctx,{agent:{model:{provider:'openai',modelId:'gpt-5.4'}}});
    const task=await root.commit(tx=>startRun(tx,Run,config('trace')),ctx);
    const completed=h.waitForTask(task,withAbortSignal(AbortSignal.timeout(15_000),ctx));
    await Promise.race([intercepted.promise,completed.then(()=>assert.fail('No retry after stream interruption'))]);
    const active=(await h.snapshot(RunRecord,'trace',ctx))!.progress;
    assert.equal(active.active['0.0'].stage,'generation');
    assert.deepEqual(scoreBegins,[]);
    const call=active.modelCalls['0.0:generation'];
    assert.equal(call.candidateId,'0.0');
    assert.deepEqual(call.attempts.map((a:any)=>[a.number,a.durableAttempt,a.status]),[
      [1,1,'failed'],[2,1,'failed'],[3,2,'running']
    ]);
    const [overload,interruption]=call.attempts;
    assert.equal(overload.httpStatus,503);
    assert.equal(overload.reason,'provider_error');
    assert.equal(overload.firstResponseMs,undefined);
    assert.ok(overload.retryGapMs>=20);
    assert.equal(interruption.reason,'stream_interrupted');
    assert.equal(interruption.backoffMs,50);
    assert.ok(interruption.firstResponseMs>=4);
    assert.ok(interruption.durationMs>=interruption.firstResponseMs);
    assert.ok(!JSON.stringify(call).includes('private diagnostic'));
    await h.close(ctx);
    h=await open();
    await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(15_000),ctx));
    const [generation]=(await h.snapshot(RunRecord,'trace',ctx))!.generations;
    const attempts=generation.modelCalls['0.0:generation'].attempts;
    assert.deepEqual(attempts.map((a:any)=>a.status),['failed','failed','interrupted','succeeded'],JSON.stringify({drafts,attempts}));
    assert.equal(attempts[2].durationMs,undefined);
    // Pi may finish the resumed helper before the owner reattaches its live observer.
    if(attempts[3].durableAttempt!==undefined)assert.ok(attempts[3].durableAttempt>=2,JSON.stringify(attempts));
    else assert.equal(attempts[3].firstResponseMs,undefined);
    assert.equal((await h.snapshot(RunRecord,'trace',ctx))!.modelSubmissions,4);
    assert.equal(generation.rows.length,1);
    assert.equal(scoreBegins.length,1,JSON.stringify(generation.rows));
    assert.ok(scoreBegins[0]>=interruption.startedAt+interruption.durationMs+interruption.backoffMs);
    assert.equal(generation.rows[0].scores.quality,1);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});

import {saveLibraryRevision} from '../src/factor-library.ts';
import type {ModelChoice,ResearchProfiles} from '../src/model-settings.ts';
import {prepared,testWindow,scores} from './workflow-fixture.ts';
import {metrics} from '../src/method.ts';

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

test('mock Pi routes four profiles, exposes tools only to planning and research and keeps independent promotion separate',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'az-tool-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const profiles:ResearchProfiles={
    lead:{provider:'openai',model:'gpt-5.2',thinking:'xhigh',speed:'default'},
    research:{provider:'openai-codex',model:'gpt-6.2-astra',thinking:'low',speed:'ultrafast'},
    coder:{provider:'openai',model:'gpt-5.1',thinking:'medium',speed:'priority'},
    reviewer:{provider:'openai',model:'gpt-5.4',thinking:'high',speed:null},
  };
  const prior='local:prior:0.0@1',later='local:later:0.0@1';
  const calls:{choice:ModelChoice;session:string;tools:string[];prompt:string}[]=[];
  const {models,model}=await scriptedModels((users,_signal,choice,session,transcript)=>{
    const prompt=users.at(-1)!;
    const tools=new Set<string>();
    for(const m of transcript.messages){
      for(const x of m.toolsAdded??[])tools.add(x.name);
      for(const x of m.toolsRemoved??[])tools.delete(x.name);
    }
    calls.push({choice,session,tools:[...tools].sort(),prompt});
    if(choice.model===profiles.lead.model||choice.model===profiles.research.model){
      const result=transcript.messages.find((m:{role:string})=>m.role==='toolResult');
      if(!result)return {id:'local-search',name:'search_local_factors',arguments:{query:'depth recovery'}};
      const matches=JSON.parse(result.content[0].text);
      assert.deepEqual(matches.results.map(({id}:{id:string})=>id),[prior]);
      assert.equal(matches.results[0].code,undefined);
      if(choice.model===profiles.lead.model){
        const content=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"lenses":'))!);
        return JSON.stringify({briefs:{[content.lenses[0].name]:'Test depth recovery.'},sourceIds:[prior]});
      }
      return JSON.stringify({name:'Recovery',hypothesis:'Slow reversal.',formula:'price',rationale:'Price can reverse.',
        fields:['price'],sourceIds:[prior]});
    }
    if(choice.model===profiles.coder.model)return JSON.stringify({code:'price',inputs:{fields:['price']}});
    return JSON.stringify({codeQuality:{pass:true},logic:{pass:true}});
  });
  const {extension,Run}=createCogAlpha({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},{
    keys:metrics,contract:'Test factor',describe:async()=>({queryWindow:testWindow}),prepare:async()=>prepared,
    score:async()=>({scores:scores()}),
  });
  const registry=createRegistry();registry.install(extension);
  const h=await Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),{registry,models},ctx);
  try{
    const root=await h.root(ctx,{agent:{model:{provider:model.provider,modelId:model.id}}});
    const task=await root.commit(async tx=>{
      for(const id of [prior,later])await saveLibraryRevision(tx,{
        id,name:'Depth recovery',code:'private-source',hypothesis:'Depth recovers after shocks.',
        formula:'depth',operator:'discovery',stage:'design',revisionId:'0.0@1',parentRevisionIds:[],
        inputs:{fields:['price']},evaluationMode:'time_series',origin:'local',runId:id===prior?'prior':'later',
        sourceEndNs:id===prior?'100':'200',candidateId:'0.0',
      });
      return startRun(tx,Run,config('roles',{profiles,localFactorSearch:true,webResearch:true}));
    },ctx);
    const result=await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx));
    const run=await h.snapshot(RunRecord,'roles',ctx);
    assert.equal(result.state.outcome.status,'completed',JSON.stringify(run));
    assert.deepEqual(calls.map(c=>c.choice),['lead','lead','research','research','coder','reviewer','reviewer'].map(r=>profiles[r]));
    assert.ok(calls.slice(0,4).every(c=>c.tools.join(' ')==='search_local_factors search_public_research'));
    assert.ok(calls.slice(4).every(c=>!c.tools.length));
    assert.equal(calls[0].session,calls[1].session);
    assert.notEqual(calls[5].session,calls[6].session);
    assert.ok(calls.every(c=>!c.prompt.includes('private-source')&&!c.prompt.includes(later)));
    assert.ok(calls[2].prompt.includes(prior));
    const [g]=run!.generations;
    assert.deepEqual(g.rows[0].revisions[0].sourceIds,[prior]);
    assert.deepEqual(g.elites,['0.0']);
  }finally{await h.close(ctx);}
});
