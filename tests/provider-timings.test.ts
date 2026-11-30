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
import {createCogAlpha,Runs} from '../src/extension.ts';
import {paper} from '../src/method.ts';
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
  let drafts=0;
  const fetchFixture:typeof fetch=async(_input,options)=>{
    const body=JSON.parse(options!.body as string);
    const user=body.input.findLast((entry:any)=>entry.role==='user');
    const prompt=typeof user.content==='string'?user.content:user.content.map((item:any)=>item.text).join('');
    if(prompt.includes('{"briefs":')){
      const plan=JSON.parse(prompt.split('\n').find((line:string)=>line.startsWith('{"lenses"')));
      return responses(JSON.stringify({briefs:Object.fromEntries(plan.lenses.map(({name}:any)=>[name,'Test the native price.']))}));
    }
    if(prompt.includes('{"summary":'))return responses('{"summary":"Recorded"}');
    if(prompt.includes('"codeQuality"'))return responses('{"codeQuality":{"pass":true,"reason":"Valid"},"logic":{"pass":true,"reason":"Valid"}}');
    drafts++;
    if(drafts===1)return new Response('{"error":{"message":"server overloaded, private diagnostic"}}',{
      status:503,headers:{'Content-Type':'application/json','retry-after-ms':'24'}
    });
    if(drafts===2)return responses('',true);
    if(drafts===3){
      intercepted.resolve();
      await delay(30_000,undefined,{signal:options!.signal!});
    }
    return responses('{"name":"native","hypothesis":"Observed price predicts returns.","formula":"price","code":"price"}');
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
  });
  registry.install(extension);
  const dir=await mkdtemp(join(tmpdir(),'az-provider-timings-'));
  const open=async()=>Harness.open(await openNodeSqliteStorage(join(dir,'pi.db')),
    {models,registry,settings:{stream:{maxRetries:1},retry:{baseDelayMs:50}}},ctx);
  let h=await open();
  try{
    const root=await h.root(ctx,{agent:{model:{provider:'openai',modelId:'gpt-5.4'}}});
    const task=await root.commit(async tx=>{
      (await tx.doc(Runs,root.id)).runs.trace={id:'trace',status:'queued',generations:[]};
      return tx.createTask(Run,{id:'trace',seed:1,leadPlanning:true,rules:{...paper,initial:1,generations:0}},
        {ownership:{kind:'conversation'}});
    },ctx);
    const completed=h.waitForTask(task,withAbortSignal(AbortSignal.timeout(15_000),ctx));
    await Promise.race([intercepted.promise,completed.then(()=>assert.fail('No retry after stream interruption'))]);
    const active=(await h.snapshot(Runs,root.id,ctx))!.runs.trace.progress;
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
    const [generation]=(await h.snapshot(Runs,root.id,ctx))!.runs.trace.generations;
    const attempts=generation.modelCalls['0.0:generation'].attempts;
    assert.deepEqual(attempts.map((a:any)=>a.status),['failed','failed','interrupted','succeeded'],JSON.stringify({drafts,attempts}));
    assert.equal(attempts[2].durationMs,undefined);
    assert.ok(attempts[3].durableAttempt>=2);
    assert.equal(generation.rows.length,1);
    assert.equal(scoreBegins.length,1);
    assert.ok(scoreBegins[0]>=interruption.startedAt+interruption.durationMs+interruption.backoffMs);
    assert.equal(generation.rows[0].scores.quality,1);
  }finally{await h.close(ctx);await rm(dir,{recursive:true,force:true});}
});
